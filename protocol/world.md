# vr-lobby World Protocol v1

The wire format of the **agent world**: a replicated set of entities that the players' AI agents build
in the room, on three data channels next to `control` and `avatar`. What it is for:
[docs/AGENT-WORLD.md](../docs/AGENT-WORLD.md). It adds to [what the pages say to each other](README.md) and changes
nothing in it. JSON Schema: [world-messages.schema.json](world-messages.schema.json), generated from the code that checks
the messages (`web/src/world/wire/`), and `WorldStatePacket` and `WorldAssetChunk` in [schema.json](schema.json);
byte-exact packets: `world_state_packets` and `world_asset_chunks` in [test-vectors.json](test-vectors.json).

| Channel | Opened by | Options | Carries |
|---|---|---|---|
| `world` | host | `{ ordered: true }` | UTF-8 JSON messages, ≤ 16 384 bytes each |
| `world-state` | host | `{ ordered: false, maxRetransmits: 0 }` | Little-endian binary packets, ≤ 30 Hz |
| `world-assets` | host | `{ ordered: true }` | Little-endian binary chunks of models, pictures and sounds (§7) |

A guest binds channels by label and ignores labels it does not know, so a client without the world is
unaffected. A peer that never says `world_hello` has no world: send it nothing but the hello.

Peers: `0` is the host, `1` the guest. World v1 has no others.

The two sides are called "a side" below. A **local change** is one made on that side, by its player, its
agent or its own rules; everything else arrives as a message.

## 1. Messages (`"world"`)

| `type` | Fields | Meaning |
|---|---|---|
| `world_hello` | `v` (`1`), `peer_id`, `engines` (≤ 32 names), `entities` (count, at most 512), optionally `many` (`true`: takes a `world_join` of more than 512, §2), `audio_zones` (`true`), `audio_zones_mic` (`true`) | First message on the channel, from both sides, once (§4). `audio_zones` says this side accepts `audio_zone` on entities and patches; `audio_zones_mic` says it also accepts `audio_zone.mute_mic` |
| `world_join` | `rev`, `physics`, `entities` (count) | From the side whose world stays: its physics, and how many `world_spawn`s follow (§4) |
| `world_spawn` | `rev`, `entity` | Add an entity |
| `world_update` | `rev`, `id`, `nid`, `patch` | Change an entity. Each key replaces that component whole; `null` removes it; an absent key leaves it alone |
| `world_remove` | `rev`, `id` | Remove an entity |
| `world_reset` | `rev` | A player cleared the world: remove every entity. Physics stay |
| `world_physics` | `rev`, `physics` | Change the room's physics |
| `world_own` | `id`, `nid`, `peer_id`, `seq` (`1..4294967295`) | `peer_id` now simulates the entity (§3) |
| `world_event` | `event` | Something happened that the other side should know of |
| `world_engines` | `engines` (≤ 32 names) | The sender's engines are no longer those of its hello: one failed to load, or loaded after all. Replaces the list (§2) |
| `world_asset_need` | `hash` | Send me this asset (§7) |
| `world_asset_meta` | `hash`, `size`, `mime` | I have it, and this is what it is (§7) |
| `world_asset_none` | `hash` | I do not have it (§7) |
| `world_script` | `name`, `load` (`1..4294967295`), `part` (`0..parts-1`), `parts` (`1..64`), `text` | One part of a shared rule script for the receiver to run a copy of (§8). Optional |
| `world_script_end` | `name` | The sender no longer runs that shared script: end the copy (§8) |
| `world_behaviors_need` | `req` (`1..4294967295`), `name` (an id, may be absent) | Send me the behavior of that name that is saved on your computer, or the list of them (§8). Optional |
| `world_behaviors` | `req`, `part` (`0..parts-1`), `parts` (`1..64`), `text` | One part of the answer to that `req` (§8) |
| `world_talk` | `on` (`true` or `false`) | The sender's player began, or stopped, speaking to their agent: play the chime that player hears. Optional; changes nothing in the world |
| `world_room` | `room` (a room's id: `lobby`, or 1–40 of `a-z`, `0-9`, `_`, `-`), optionally `name` (at most 80 characters) and `go` (`leave` or `arrive`) | Which room the world shows (§8, Rooms). Optional; a side that never sends it knows of no rooms |
| `world_actor` | `id`, `name` (1–80 characters), `pos`, `rot`, `state` (`idle`, `working`, `asking` or `looking`), optionally `agent` (`true`), `busy` (`true`), `color` (`#rrggbb`) and `hands` (two positions) | The sender has this puppet in the room, or it changed: whole each time (§8). Optional; changes nothing in the world |
| `world_actor_gone` | `id` | The sender no longer has it. Optional |
| `world_voice_hears` | `on` (`true` or `false`), optionally `cues` (only `true`) | Whether the sender's player listens to puppets' voices (§8). Optional |
| `world_voice` | `actor`, `say` (`0..4294967295`), `part` (`0..parts-1`), `parts` (`1..234`), `data` (base64, at most 12000 characters), optionally `volume` (`0..2`), `cued` (only `true`) | One part of the sound of what the sender's puppet `actor` just said (§8). Optional |
| `world_hush` | `actor`, `yours` (only `true`, or absent) | A puppet was slapped: the sender's `actor`, or with `yours` the receiver's (§8). Optional |
| `world_speaking` | `on` (`true` or `false`) | The sender's player is speaking, or no longer: no agent begins an answer meanwhile (§8). Optional |
| `world_voice_ready` | `actor`, `say` (`0..4294967295`) | The receiver's voice `say` is here and can begin, or cannot be played (§8). Optional |
| `world_voice_echo` | `at` (`0..1e12`), optionally `back` (only `true`), `here` (`0..1e12`) | How long a word takes: without `back`, the receiver sends it back at once with it, and its own clock in ms as `here` (§8). Optional |
| `world_voice_start` | `actor`, `say` (`0..4294967295`), optionally `from` (seconds, `0..600`), `at` (`0..1e12`) | The sender's voice `say` begins, `from` so far into it, at `at` by the receiver's clock or else now (§8). Optional |
| `world_voice_pause` | `actor`, `on` (`true` or `false`), `yours` (only `true`, or absent) | A player holds what a puppet says, or lets it go on: the sender's `actor`, or with `yours` the receiver's (§8). Optional |
| `world_voice_state` | `actor`, `voice` (`silent`, `queued`, `speaking` or `paused`) | What the voice of the sender's puppet is doing, for the receiver's scripts and agents (§8). Optional |

`rev` (`1..4294967295`) says when a change was made; §5 says which change stands when two cross. The
`nid` in `world_update` and `world_own` says which entity is meant when an `id` has been used again.

Receivers validate every message against the limits below and **drop it whole** if anything is out of
range; nothing is clamped. Unknown fields inside `entity`, `patch`, `physics` and `event`, and inside the
objects they hold, are out of range too. An unknown field next to `type` is ignored and an unknown `type`
is dropped, so that a later build can add either. To add a field or a message, follow
[README.md, Adding to it](README.md#adding-to-it): a new field next to `type` needs nothing more, but **one inside an
entity, a patch, a physics setting or an event makes the build before drop the whole message**, so it is sent only to a
side that said in `peer_info` that it knows it. A `world_hello` whose `v` is not `1` is dropped, which leaves the
two sides without a shared world. Applying a message never sends one.

One of each, as sent:

```json
[
  { "type": "world_hello", "v": 1, "peer_id": 0, "engines": ["none", "simple", "rapier"], "entities": 1 },
  { "type": "world_join", "rev": 5, "physics": { "engine": "simple", "gravity": [0, -9.81, 0] }, "entities": 1 },
  { "type": "world_spawn", "rev": 6, "entity": { "id": "ball", "nid": 1, "creator": 0, "owner": 0, "pos": [0, 1.2, 1], "rot": [0, 0, 0, 1], "shape": { "kind": "sphere", "size": [0.08] }, "body": { "type": "dynamic", "mass": 0.3 }, "grabbable": true } },
  { "type": "world_update", "rev": 7, "id": "ball", "nid": 1, "patch": { "material": { "color": "#ff4444" }, "grabbable": null, "linvel": [0, 3, 0] } },
  { "type": "world_remove", "rev": 8, "id": "ball" },
  { "type": "world_reset", "rev": 9 },
  { "type": "world_physics", "rev": 10, "physics": { "engine": "rapier", "gravity": [0, 0, 0], "time_scale": 0.5, "floor": false, "params": { "iterations": 8 } } },
  { "type": "world_own", "id": "ball", "nid": 1, "peer_id": 1, "seq": 1 },
  { "type": "world_event", "event": { "name": "release", "id": "ball", "peer_id": 1, "data": { "vx": 0.4, "vy": 2, "vz": -3.1 } } },
  { "type": "world_engines", "engines": ["none", "simple"] },
  { "type": "world_asset_need", "hash": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d" },
  { "type": "world_asset_meta", "hash": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d", "size": 2984, "mime": "model/gltf-binary" },
  { "type": "world_asset_none", "hash": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d" },
  { "type": "world_script", "name": "toss", "load": 71003, "part": 0, "parts": 1, "text": "{\"script\":\"world.log(world.home)\",\"vars\":{\"score\":0}}" },
  { "type": "world_script_end", "name": "toss" },
  { "type": "world_behaviors_need", "req": 5120, "name": "wave" },
  { "type": "world_behaviors", "req": 5120, "part": 0, "parts": 1, "text": "{\"behaviors\":[{\"name\":\"wave\",\"about\":\"A puppet waves. vars: puppet.\",\"vars\":{\"puppet\":\"\"},\"script\":\"world.log(world.vars.puppet)\"}]}" },
  { "type": "world_talk", "on": true },
  { "type": "world_actor", "id": "c1", "name": "Builder", "pos": [0.4, 1.4, 1.1], "rot": [0, 0, 0, 1], "state": "idle" },
  { "type": "world_actor_gone", "id": "c1" },
  { "type": "world_voice_hears", "on": true },
  { "type": "world_speaking", "on": true },
  { "type": "world_voice_pause", "actor": "c1", "on": true },
  { "type": "world_voice_state", "actor": "c1", "voice": "speaking" },
  { "type": "world_voice", "actor": "c1", "say": 4, "part": 0, "parts": 1, "data": "UklGRiQAAABXQVZF" }
]
```

### Entity

| Field | Type | Limits |
|---|---|---|
| `id` | string | `^[a-z0-9][a-z0-9_-]{0,47}$`, unique in the room |
| `nid` | integer | Network id for `world-state`, allocated by the creator: host `1..32767`, guest `32768..65534` |
| `creator` | peer | The side that spawned it; never changes |
| `owner` | peer | The side that simulates it |
| `pos` | `[x, y, z]` | Room frame, metres, +Y up, floor at `y = 0`; each within ±30 |
| `rot` | `[x, y, z, w]` | Unit quaternion, each component within ±2; a length within 0.1 of 1 is accepted and normalised |
| `scale` | number | `0.01..20`, default 1 |
| `shape` | `{ kind, size }` | See below |
| `material` | object | `color`, `emissive` (`^#[0-9a-f]{6}$`); `opacity`, `metalness`, `roughness` (`0..1`); `texture`, the hash of a picture (§7) shown on the `shape` and multiplied by `color`, which is then white by default |
| `body` | object | See below. Its collider is the `shape`; a sender must not make a body without one |
| `grabbable` | boolean | A player can pick it up |
| `label` | object | `text` (1–200 characters), `size` (`0.01..2` m), `color` |
| `tags` | list | ≤ 8, same pattern as `id`. A tag `g-<name>` puts the entity into that set: the page gives the set one gizmo, which moves all of it, and its entities none. To a page that does not know this it is a tag like any other |
| `model` | object | Drawn in place of the `shape`, see below |
| `sound` | object | Heard from the entity's position, see below |
| `audio_zone` | object | Per-listener audio effect applied while inside the entity's `shape`; requires `shape` and is sent only to peers that announce `audio_zones: true` in `world_hello` |

The first six are required in `world_spawn`. Lengths of text are counted in Unicode characters, not in bytes
or UTF-16 units. A `patch` may hold the others and `pos` and `rot` (not
`null`), and also `linvel` (m/s) and `angvel` (rad/s), each axis within ±300. Velocities launch or stop
the body once; they are not part of the entity. Transparent parts of a `texture` are cut out where its opacity is below
one half.

| `shape.kind` | `size`, metres, each `0.005..20` |
|---|---|
| `box` | `[x, y, z]` full extents |
| `sphere` | `[radius]` |
| `cylinder`, `cone` | `[radius, height]`, axis along +Y |
| `capsule` | `[radius, height]`; the height includes both caps, so it is at least twice the radius |
| `torus` | `[radius, tube]`, in the XZ plane; `tube` is at most `radius` |

| `body` field | Range | Default |
|---|---|---|
| `type` | `"dynamic" \| "fixed" \| "kinematic"` | required |
| `mass` | `0.001..10000` kg | 1 |
| `restitution` | `0..1` | 0.3 |
| `friction` | `0..2` | 0.6 |
| `linear_damping`, `angular_damping` | `0..100` | 0.05 |
| `gravity_scale` | `-10..10` | 1 |
| `sensor` | boolean | false |

| `model` field | Range | Default |
|---|---|---|
| `asset` | hash of a model (§7) | required |
| `scale` | `0.0001..1000`, on top of the entity's `scale` | 1 |
| `offset` | `[x, y, z]` m, each within ±30: from the entity's position to the model's origin, in the entity's frame and before its `scale` | `[0, 0, 0]` |

| `sound` field | Range | Default |
|---|---|---|
| `asset` | hash of a sound (§7) | required |
| `volume` | `0..1` | 1 |
| `loop` | boolean | false |
| `autoplay` | boolean: start when the entity is spawned, or when a patch gives it this sound | false |
| `ref_distance` | `0.1..20` m, within which it is at full volume; beyond, it fades with `ref_distance / distance` | 1 |

| `audio_zone` field | Range | Default |
|---|---|---|
| `profile` | `"normal" \| "muffled" \| "reverb" \| "cathedral" \| "underwater" \| "echo" \| "radio" \| "bright"` | `"normal"` |
| `gain` | `0..2` (0 mutes, 1 normal) | 1 |
| `priority` | integer `-1000..1000` (higher wins; ties go to smaller shape volume, then `id`) | 0 |
| `targets` | ≤ 5 of `"all" \| "voice" \| "agents" \| "screens" \| "world"` | `["all"]` |
| `fade_s` | `0.02..5` s transition smoothing | 0.15 |
| `lowpass_hz` | `100..20000` Hz (overrides profile cutoff) | profile |
| `wet` | `0..1` (overrides profile reverb/echo wet mix) | profile |
| `mute_mic` | boolean (opt-in: mutes outgoing mic to others while inside; sent only to peers advertising `audio_zones_mic: true`) | false |

The `shape` stays the collider of an entity with a `model`, and is what is shown until the model is there or if it
never comes. A sound without `loop` that is part of a world being joined is not played: it belongs to a moment that
has passed.

A room holds **15 000** entities (256 until 2027-01-02): a side that has that many must not spawn more. As both sides can reach the
limit at the same moment, a receiver accepts up to 30 000 and drops a `world_spawn` only beyond that.

A side from before 2027-01-02 holds 512, and refuses a hello or a join that says more. So the hello never says more
than 512 in `entities`, where only "none" and "some" matter, and a side that takes more says `many: true` in it. To one that does not,
`world_join` says at most 512 and only as many spawns follow: it shows that part of the room, and has the rest when its page was
renewed and the two meet again.

### Physics

| Field | Range | Default |
|---|---|---|
| `engine` | `^[a-z0-9][a-z0-9:_-]{0,63}$` | required |
| `gravity` | `[x, y, z]` m/s², each within ±100 | required |
| `time_scale` | `0..4` | 1 |
| `floor` | boolean | true |
| `params` | ≤ 16 engine settings | none |

Before the first `world_physics` or `world_join`, the physics are
`{ "engine": "box3d", "gravity": [0, -9.81, 0] }` (`simple` in builds before 2027-01-02; the `world_join` tells a
guest which it is). A `world_physics` replaces all fields; one that is left
out goes back to its default. What the built-in engines do: [docs/WORLD-PHYSICS.md](../docs/WORLD-PHYSICS.md).

An `engine` the receiver does not have is still accepted: that side then simulates nothing except what its
player holds, and shows what it receives. The other side, which knows from the `engines` in the hello, takes
over every `dynamic` body (§3).

A side whose engines change after its hello sends `world_engines` with the whole new list: an engine it
listed would not load (a failed download, say), or one that failed has loaded after all. The receiver
uses that list from then on in place of the hello's, and takes over the bodies as above. `world_engines`
has no `rev`, changes nothing in the world, and may arrive at any time after the hello, also between a
`world_join` and its spawns, where it does not count as "another kind of message" (§4).

### Event

| Field | Type | |
|---|---|---|
| `name` | same pattern as `id` | required: `contact`, `enter`, `leave`, `grab`, `release`, `play`, `stop` (§6), or a rule set's own |
| `id`, `other` | entity ids | optional |
| `peer_id` | peer | optional: the player involved. The event of an `EventButton` in a window carries whoever pressed it |
| `data` | object | optional, see below |

`params` and `data` hold at most 16 entries. Names match `^[A-Za-z][A-Za-z0-9_]{0,47}$`; values are
finite numbers, booleans or strings of at most 200 characters.

## 2. Body states (`"world-state"`)

```text
Offset  Size  Field           Type        Encoding
------  ----  -----           ----        --------
0       1     magic_ver       u8          0xB1 (high nibble 0xB = magic, low nibble 1 = version)
1       1     peer_id         u8          Sender
2       2     seq             u16 LE      Wrapping packet number
4       1     count           u8          Number of bodies that follow
--- count times ---
+0      2     nid             u16 LE      1..65534
+2      6     pos_mm          [i16; 3] LE Room-frame position in mm, clamped to ±32.767 m
+8      4     rot_s3          u32 LE      Smallest-three unit quaternion (README.md, §3)
+12     6     linvel_cm_s     [i16; 3] LE Linear velocity in cm/s, clamped to ±327.67 m/s
+18     1     flags           u8          bit 0 (0x01): sleeping
                                          bits 1..7: reserved (0 in v1; receivers ignore them)
```

- **Size:** `5 + 19 × count` bytes exactly. Any `count` up to 255 is valid. Senders keep a packet within **1100 bytes** (57 bodies) and
  split longer lists; every packet gets its own `seq`.
- Receivers drop a packet with another `magic_ver`, a length that does not match `count`, or a `nid` of
  0 or 65535. They skip bodies whose `nid` they do not know or whose `owner` is not the sender. (A side
  without the room's engine skips only what its own player holds: the sender is about to own the rest.)
- Compare `seq` with the wrap-aware rule in README.md, **per body**: the packets of one tick may arrive
  in any order, and each holds different bodies. Start over, taking any `seq`, when the body changes
  owner and after a second without a packet for it: the sender may have reloaded.
- Send only what moves by itself: awake `dynamic` bodies this side owns, whatever its player is holding, and
  what one of its rule sets is moving; the last two with or without a `body`. Anything else changes place
  through `world_update`.
- When a body comes to rest, send it a few more times with `sleeping` set (any one packet may be lost),
  then leave it out while it stays there.
- Packets go out with a frame, up to one frame after they are due. The web client sends where a moving body was when
  the packet was due, so that the poses are evenly spaced in time. A receiver may rely on this to even out packets that
  the network held back, by their `seq`, but must also make do with a sender that does not do it.
- A receiver that simulates the body as well (§3) corrects its copy with each state. There is no time in a
  packet, and the latency is not estimated: set to a state, the copy is as far behind as packets take on average, and
  both engines make the same motion from there. The web client moves the copy a quarter of the way to the pose
  received, or all the way if it is more than 0.75 m off, and gives it the `linvel` received. The spin is not in the
  packet: it is told from two rotations in a row. What is shown of the copy drifts to the corrected place, without a jump.
  A state with `sleeping` is where the body rests: the copy is put there, at rest, and put back if it moves
  away, until a state without `sleeping` comes or this side takes the body over.
- A receiver that does not simulate the body shows it at the poses received, a little late (the web client:
  100 ms), so that there is usually a next pose to move to.

## 3. Ownership

The owner runs an entity in its physics engine and streams its state. Both sides keep a `seq` per
entity, 0 when it is spawned.

- To take an entity over: add 1 to its `seq`, set `owner` to yourself, send `world_own`.
- On receiving `world_own`: accept it if its `seq` is higher than yours, or equal and its `peer_id` is
  lower than the current `owner`. Otherwise ignore it: the sender will receive the claim that beat it.
- When the peer leaves, the side that remains owns everything.

A side takes an entity over when

- its player picks it up;
- one of its rule sets moves it, if it is not `dynamic`, `fixed` or in the other player's hand. The `grab` event comes
  after the claim: do not take back in this way what the other side claimed or moved in the last 250 ms;
- a local change moves or launches a `dynamic` body that the other side owns: otherwise the owner's next
  packet would put it back;
- a moving body of its own, or one its player holds or one of its rule sets moves, touches a `dynamic` body
  of the other side that is not being held, so that the hit takes effect at once. If this side simulates
  that body as well (below), one of three must hold: that body is at rest; or this side's body is held or
  moved by a rule set; or it was the faster of the two. And the other side must not have taken that body
  from this side in the last 300 ms, unless this side's player holds the body that hit. If this side does
  not simulate it, that body must be at rest;
- the other side's hello did not list the room's engine: then all of its `dynamic` bodies, except one its
  player holds until that is released.

These are what the web client does, and a client should do the same; the rules for `seq` above hold
whatever the reason.

**The side that does not own a body.** If both sides run the room's engine, it simulates a `dynamic` body
of the other side as well, unless that body is in the other player's hand. The body is dynamic in its engine
too, and the states received correct it (§2). It never sends states for it. When this side takes such a body
over, the body goes on from its state in this engine, and when the other side takes one of this side's, it
stays in the engine as it is. Any other body of the other side is, to this engine, one that is moved from
outside: kinematic, at the pose received. That holds for a body in the other player's hand, a `kinematic`
body, the engine `none`, and a side without the room's engine.

## 4. Joining

1. When `world` opens, each side sends `world_hello` with the number of entities it has. There is one
   hello per side and channel; ignore any further one.
2. Once a side has sent its hello and received the other's, it knows whose world stays, from those two
   counts: **the host's, unless the host has 0 entities and the guest has some** (a host that reloaded).
3. The winner sends `world_join`, then one `world_spawn` per entity with its current pose and `owner`, then the
   `world_event`s that bring the other side's sounds to its own (§6, `play` and `stop`).
   The join has `rev = clock + 1`; its spawns all have the join's `rev + 1`, which is then the winner's
   clock. A winner whose clock is above 2147483647 sets it to 0 first, so its join has `rev` 1: every
   stamp is set afresh in step 5, and this is where a clock that has climbed far comes down again.
4. The other side collects the spawns and, once it has as many as the join announced, replaces its whole
   world with them in one step, whatever the stamps say. If another kind of message arrives first, an
   invalid spawn was dropped: go ahead with the rest.
5. Both sides now forget their earlier stamps, removals and ownership `seq`s, and hold the same:
   physics and clear are stamped `(join rev, winner)`, each entity and all its components
   `(join rev + 1, creator)`, and every ownership `seq` is 0. The side that joined sets its clock to the
   join's `rev + 1`, also if its own was higher: nothing older than the join is left there. A
   `world_join` with `rev` 4294967295 leaves no room for its spawns and is ignored.

Neither side sends anything but the hello before this. The winner may from step 3 on, the other side
after step 4. What the other side changes until then is applied locally, not sent, and replaced along
with the rest of its world.

A `world_join` before the hellos have been exchanged is ignored. A later, second one on the same channel is
followed in the same way as the first; a v1 sender never sends it.

If a client loses its world while the channel stays open, it has to reconnect. When the channel closes, both
sides forget the hellos; stamps and clock stay until the next join replaces them.

## 5. Which change stands

Each side applies its own changes at once, so changes cross on the wire. These rules are normative: with
them both sides end up with the same entities and physics, whatever crossed.

**Clock.** Each side keeps a counter, 0 at first. A change made here has `rev = clock + 1` and sets the
clock to it. On receiving a `rev`, set `clock = max(clock, rev)`; a `world_join` sets it as §4 says.

**A `rev` from nowhere.** Two sides that are in step are never far apart. A message other than
`world_join` whose `rev` is more than 1048576 above the receiver's clock is ignored whole, and so is a
`world_own` whose `seq` is that far above the receiver's for the entity. Otherwise one faulty message
would carry the receiver's counter to the limit, where its own changes could no longer be numbered. A
side whose clock does reach 4294967295 can change nothing until the next join.

**Stamp.** A change is stamped `(rev, peer)`, where `peer` is the side that sent the message, or for a
`world_spawn` the entity's `creator`. Stamp A beats stamp B if its `rev` is higher, or if the `rev`s are
equal and its `peer` is lower.

**What is stamped.** The physics; the last `world_reset`; and per entity its spawn and, separately, each
of `pos`, `rot`, `scale`, `shape`, `material`, `body`, `grabbable`, `label`, `tags`, `model`, `sound` and `audio_zone`. A component that
was not changed since the spawn has the spawn's stamp, also if the entity does not have it. Poses from
the simulation (§2) have no stamp and change none.

| Message | Applies if its stamp beats |
|---|---|
| `world_spawn` | The last reset, the removal of that `id` if there was one, and the spawn of the entity that has the `id` now, if any. That entity is then replaced, components and ownership included. A spawn whose `nid` belongs to an entity with another `id` is ignored |
| `world_update` | For each key in the patch on its own, that component's stamp. Keys that do not are left out, the others apply. `linvel` is held against the stamp of `pos` and `angvel` against that of `rot`, as they were before this patch, and neither has a stamp itself |
| `world_remove` | The spawn of the entity; if there is no entity with that `id`, its last removal. Remember the removal's stamp in both cases, unless the last reset beats it |
| `world_reset` | The last reset; then it removes each entity whose spawn it beats. Remember its stamp |
| `world_physics` | That of the current physics |

- A `world_update` or `world_own` whose `id` is unknown, or whose `nid` is not that of the entity with
  that `id`, is ignored: it was meant for an entity that is gone.
- Removals have to be remembered only while an older spawn may still be on its way. Keep the last 512; a
  reset covers those it beats.
- `world_own` has no `rev`; it goes by `seq` (§3).

So changes to different components of one entity both stand, and of two changes to the same component
the later one does, or the host's if they are level.

**Not covered:**

- What two changes mean *together*. One side removing a `shape` while the other adds a `body` leaves a
  `body` without a `shape`, on both sides: it is stored, and not simulated until there is a shape again.
- Poses of moving bodies. They follow the owner's stream and are close, not identical.
- `world_event`: events are reports, delivered in the order of their sender, and settle nothing.
- Where an entity that is not `dynamic` ends up when a player puts it down or a rule set stops moving it: only
  the last few packets of §2 say so, and all of them can be lost. The next `world_update` of its `pos`, or a join, puts it right.

Two agents that spawn the same `id` at the same moment lose one of the two entities. A client that
generates ids should therefore make them differ by side; the web client numbers them odd for the host and
even for the guest.

## 6. Events

Sent for the other side's agent or rule set, which would otherwise see only half of what happens. The names
below have a fixed meaning; a rule set can use any other name (§8).

| `name` | When | `id` | `other` | Also |
|---|---|---|---|---|
| `contact` | Two bodies begin to touch; not again until they have been apart | The dynamic one | What it met | |
| `enter`, `leave` | A body begins or ceases to overlap a `sensor` | The sensor | The body | |
| `grab` | A player, or one of their puppets (§8), picked something up | The entity | | `peer_id`; for a puppet `data` `{ puppet }`, its id among that player's, and `caught: true` when it took the thing out of the air |
| `release` | They let go of it | The entity | | `peer_id`; `data` `{ vx, vy, vz }`, the speed of the throw in m/s, and for a puppet `puppet` |
| `audio_zone_enter`, `audio_zone_leave` | A player's listener enters or leaves an entity with `audio_zone` | The zone entity | | `peer_id` |
| `play`, `stop` | Somebody starts the entity's `sound` from its beginning, or stops it | The entity | | `play` after a join: `data` `{ at_s }`, see below |
| `rules` | A rule set started or stopped on the sender's side | | | `data` `{ name, on }`: its name (same pattern as `id`) and whether it runs now |
| `rules-copy` | The sender's copy of the receiver's shared script runs, or stopped there by itself or by its player (§8) | | | `data` `{ name, load, on }`, and with `on: false` a `reason` of up to 200 characters |

- `play` and `stop` are the exception among events: they are requests, made by an agent or a rule set, and each side
  carries them out when it sends or receives one. They change nothing in the entity. So that a side which takes a world over
  (§5) hears what the winner hears, the winner sends after its spawns a `play` for every sound with `loop` that plays
  there, with `data` `{ at_s }`, the seconds it has played, and a `stop` for every sound with `loop` and `autoplay`
  that does not play there. A receiver starts a `play` with `at_s` that far into the file (modulo its length); a client
  that ignores `at_s` starts it at the beginning. An event for an entity without a `sound` does nothing. The web client skips a sound
  without `loop` whose file arrives more than 5 seconds after the `play`.
- If both bodies of a `contact` are dynamic, or both of an overlap are sensors, either can be `id`.
- Touching the floor is not reported.
- **One side reports each pair:** if one owner has both, that owner. If one of the two is `dynamic` and the
  other is not, the owner of the dynamic one. Otherwise peer 0. A side that takes a body over because its
  own hit it (§3) reports that contact. The other side's engine may notice the same hit (§3). It does not
  report it if the body that hit, the other side's, was the faster of the two, and its own body is neither
  held nor moved by a rule set.
- `leave` is also sent when one of the two is removed while they overlap (`other` or `id` then names an
  entity that is gone), but not when a `world_reset` empties the room.
- `contact` is sent to the peer at most 60 times a second; the rest are dropped. `enter` and `leave` are
  always sent, so that a count of what is inside does not drift.
- `grab` without a `release` happens: when the other player takes the thing out of the hand, or when it is
  removed. Passing it from one hand to the other is a second `grab`.
- `data` in `release` also matters to the simulation: when the thrower's side does not have the room's
  engine, the other side takes the body over on `release` and launches it at that speed.
- With the engine `none` there are no contacts and no overlaps.
- `rules` is only for showing the player what runs, and a receiver ignores one whose `data` is not of that form. A side
  sends one for each running set when the two worlds have been joined (§4), and may repeat it. Whoever receives them
  forgets them when the channel closes. A side runs at most 16 sets.

## 7. Assets

Models, pictures and sounds that entities refer to. An asset is named by the **lower-case hex SHA-256 of its
bytes** (`^[0-9a-f]{64}$`), so a name can only ever mean one thing, and what arrives can be checked against it.

| Kind | `mime` | Used by |
|---|---|---|
| Model | `model/gltf-binary` | `model.asset` |
| Picture | `image/png`, `image/jpeg`, `image/webp` | `material.texture` |
| Sound | `audio/mpeg`, `audio/ogg` (Opus or Vorbis), `audio/wav` | `sound.asset` |

An asset is at most **4 194 304 bytes**. A room holds at most **64** of them and **50 331 648 bytes** together; as
both sides can add at the same moment, a receiver accepts up to twice as much.

### Chunks (`"world-assets"`)

```text
Offset  Size  Field           Type        Encoding
------  ----  -----           ----        --------
0       1     magic_ver       u8          0xC1 (high nibble 0xC = magic, low nibble 1 = version)
1       3     reserved        [u8; 3]     0 in v1; receivers ignore them
4       32    hash            [u8; 32]    SHA-256 of the whole asset
36      4     offset          u32 LE      Where the payload goes in the asset
40      4     size            u32 LE      Size of the whole asset, 1..4194304
44      n     payload         bytes       1..16384 bytes, to the end of the message
```

Drop a message with another `magic_ver`, a payload that is empty or larger, a larger `size`, or a payload that ends
beyond `size`.

### Transfer

1. A side that meets a hash it does not have sends `world_asset_need`, once it has the other's `world_hello` and
   both channels are open. It has at most 2 open at a time.
2. The other side answers in the order of the requests, one asset after the other: `world_asset_meta`, then all
   chunks from `offset` 0 upwards without gaps. If it does not have the asset, or no entity of the room refers to it
   and its player's agent did not upload it, it answers `world_asset_none`.
3. When `size` bytes are there **and** the `world_asset_meta` has arrived, the receiver checks that the hash is
   right, that the type found in the first bytes is the announced `mime`, and the limits below. Only then does it use
   the asset or show it to anybody.

- The two channels are not ordered against each other: a chunk can arrive before its `world_asset_meta`. That is why
  each has the `size`.
- A chunk with `offset` 0 starts the asset over. Ignore any other chunk that does not continue what is there, and any
  for an asset that was not asked for.
- **Asked again** for an asset it is sending, a side starts over, with a new `world_asset_meta`. The web client
  asks again after 15 seconds without a byte of anything it asked for, or when the hash is wrong; after 3 failures it
  gives up until the next connection. An asset that is whole but breaks a limit is not asked for again.
- A side that sent `world_asset_none` and gets the asset later sends `world_asset_meta` for it, unasked. The other
  may then ask again.
- When a channel closes, both sides forget what was under way. After reconnecting, ask for what is still missing.
- All channels share one connection. Keep little queued on this one (the web client: at most 128 KiB, refilled at
  32 KiB), or the poses of players and bodies wait behind it.
- Assets do not belong to the world's state: these messages have no `rev`, and may arrive at any time after the
  hello, also between a `world_join` and its spawns, where they do not count as "another kind of message" (§4).
- A side without the channel (an older build) never answers. Ask only while the channel is open, and treat silence
  as above.

### What an asset may be

An asset is data. Nothing in it is run, and it must not make the receiver open any address. Check before decoding, as
a small file can describe something enormous, and take no length in it for granted. **Refuse** a model that

- is not one whole glTF 2.0 GLB with one buffer and a single scene with anything in it, or has a `uri` anywhere but in
  `extras`, which nothing reads: it has to contain everything it needs;
- holds pictures that are not PNG, JPEG or WebP;
- uses `KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_meshopt_compression`, `KHR_texture_basisu`,
  `EXT_texture_avif` or `EXT_mesh_gpu_instancing`, or requires any extension the receiver does not support. The web
  client supports the `KHR_materials_*` extensions that three.js does, and
  `KHR_lights_punctual` (whose lights it leaves out), `KHR_mesh_quantization`, `KHR_texture_transform` and
  `EXT_texture_webp`;
- draws more than 200 000 triangles or 512 mesh primitives, a mesh that is used several times counting each time, or has
  more than 16 textures. Points and lines count about as much as triangles.

A receiver may refuse more, against files that are small and expand to a great deal. The web client also refuses lists of
more than 4096 entries, more than 600 000 vertices in an accessor, more than 1 000 000 morphed vertices or animation keys,
buffer views that overlap to more than twice the data, accessors without data beyond 1 200 000 elements, and nodes that
contain themselves. The authoritative list is [`glb.ts`](../web/src/world/assets/glb.ts).

Also refuse a picture, or a model whose pictures together have, more than 67 108 864 pixels (8192 × 8192), and a
sound longer than 300 seconds. Pictures larger than 2048 pixels on a side are scaled down when shown (1024 when a
Steam Frame draws the room itself). Animations
in a model are not played, and its cameras are ignored.

A receiver that refuses an asset another client took shows the `shape` instead. That is a difference in what is
seen, not in the world.

## 8. Rule sets, speech and screenshots: what crosses

These are features of a page and its bridge, not of this protocol. A client can leave them out, or do them differently,
and still share a world. This is all that the other side gets to see of them:

| Feature | Crosses to the other side | Never crosses |
|---|---|---|
| Rule sets | The changes they make, as `world_spawn`, `world_update`, `world_remove` and `world_physics`; the poses of what they move, on `world-state` (§2, §3); the events they emit; the `rules` event with their names (§6); of a script loaded as shared, its text and first variables (below) | Rules, scripts that are not shared, variables as they change, logs, and captions for the player |
| Speech to the agent | Nothing on these channels. On `control`, `voice_state` with `muted` while the player speaks to the agent ([README.md](README.md)); the voice track is silent meanwhile | The recording and the text |
| Screenshots | Nothing. The other side is not told | The picture |
| Requests and captions | Nothing | Their text |
| Puppets | `world_actor` and `world_actor_gone` (below): where each is and looks, its name, what it does, and whether it is an agent's body | What moves it, what a body's agent says, what is seen from it, and which conversation a body is of |

A client that wants rule sets of its own needs only the messages above. It must run them on one side, because the two
worlds are never equal at the same moment, and should send `rules` so that the other player knows.

### Shared scripts

The web client lets an agent load a script as *shared*. The side that loaded it (its home) then asks the other side to
run a copy, so that each side's copy can simulate what its own player holds. The copies are not synchronised: the script
is told which copy it is and divides the work itself. Both messages are optional for a client: one that does not know
them drops them as unknown types, and the script then runs at its home alone.

- The home side sends the script as `parts` messages `world_script` with `part` counting from 0, one after the other.
  The `text`s, joined in that order, are the JSON text of `{ "script": <text of at most 65 536 bytes of UTF-8>, "vars":
  { <name>: <number, boolean or text of up to 200 characters>, … at most 64 } }`. A sender cuts the JSON text wherever it
  likes (the web client between UTF-16 code units), as long as every message keeps to the 16 384 bytes; a receiver joins
  before it parses. `load` is the same in all parts of one sending and differs from the sender's earlier ones.
- A receiver starts over at a `part` of 0 and forgets the parts it has when one arrives that is not the next of the same
  `load` and `parts`. With the last part it ends a copy of that `name` that it runs, checks the script and the variables
  like those of a local load, and starts the copy; if they are out of range it starts nothing. It holds at most 16 copies
  and refuses more.
- `world_script_end` ends the copy of that `name`, and drops parts received for it. The home side sends it when its set
  stops for any reason or is replaced; a replacement is an end followed by new parts.
- The home side sends the script when the set is loaded, if the worlds are joined (§4), and again from part 0 with a new
  `load` whenever a peer's `world_hello` has arrived on a new channel. A receiver ends all copies when the channel closes.
- A receiver whose copy runs sends the event `rules-copy` with `on: true`; when the copy stops without the home side
  having ended it (its player stopped it, or it failed) it sends `on: false`. `load` is that of the parts. The home side
  ignores one whose `load` is not that of its last sending. A copy that was stopped stays so until parts arrive again.
- The names of copies are a space of their own: a receiver's own set may have the same `name` as a copy it runs, and
  neither replaces the other.
- What a copy may do is the receiver's to decide. The web client runs it in the same sandbox and under the same limits as
  a script of its own agent, and lets its player stop it.

### Behaviors of the friend

A *behavior* is a rule script kept by name in a player's browser, for their agents. These two messages let the other
player's agents find, read and load it too. Both are optional: a side that does not know them drops them as unknown
types, and the one that asked goes on as if there were none.

- `world_behaviors_need` asks for the behavior `name` with its script or, without `name`, for all of them without
  their scripts. `req` is the asker's own number for the question and differs from those of its earlier ones. It is sent
  only when the worlds are joined (§4).
- The answer is `parts` messages `world_behaviors` with that `req`, cut and joined like a shared script's. The `text`s,
  joined, are the JSON text of `{ "behaviors": [ { "name": <id>, "about": <one line of up to 300 characters>, "vars":
  { <name>: <number, boolean or text of up to 200 characters>, … at most 16 }, "script": <text of at most 65 536 UTF-16
  code units, only where a name was asked for> }, … at most 64 ] }`. The list is empty where there is none.
- What the player saved is sent, and what comes with the games in their games folder; of two with one name the saved one.
  Behaviors that come with a client are not: the other side has its own.
- A receiver drops each behavior that is out of range, and an answer to a `req` that it no longer waits for. The web
  client waits 4 seconds for the answer to begin or go on.
- A client that keeps no behaviors should answer with an empty list, so that the other side need not wait.

### Puppets

A puppet is a head in the room that a side's agents and scripts move, and that a player can make the body of one of
their agents ([docs/EMBODIED-AGENTS.md](../docs/EMBODIED-AGENTS.md)). It is not an entity and has no `nid`, owner or
`rev`: each side has its own, changes them alone, and tells the other side. Both messages are optional: a client that
does not know them drops them as unknown types and shows no puppets.

- `world_actor` gives one puppet whole: `id` (same pattern as an entity's, unique among the sender's puppets), `name`,
  `pos` (its eyes, room frame, each within ±30), `rot` (a unit quaternion as for an entity; it looks along its -Z),
  `state`, `agent: true` if it is the body of one of the sender's agents (absent otherwise; any other value is out
  of range), `busy: true` while its agent is still at work on something (a receiver shows a sign over it; one that
  does not know the field ignores it), and `hands`, the positions of its left and its right hand in the room frame (each within ±30), while
  either is away from its side. Without `hands` a receiver draws them where it likes by the puppet's sides. What a
  hand holds is not said here: the entity is claimed and moved like one in a player's hand (§5), and the `grab` and
  `release` events name the puppet. A receiver that has a puppet of that `id` from this sender replaces it; otherwise it adds one. The ids of
  the two sides are spaces of their own, and neither is the space of entities.
- A sender may turn a puppet by itself: the page has the body of an agent look at its player's head while that player
  holds the control to speak to it. Nothing says so on the wire; the receiver sees it as any other change of `rot`,
  and needs to do nothing for it.
- A side has at most **32**. A receiver that holds 32 of the sender's drops a `world_actor` with a new `id`.
- The sender sends one when a puppet appears and when anything of it changes, at most 10 a second for one puppet while
  it moves, except that a change of `state` goes at once. A receiver should ease what it shows towards the last `pos`
  and `rot`, as nothing says how fast the puppet moves.
- `world_actor_gone` removes the puppet of that `id`; one for an `id` the receiver does not have is ignored.
- The sender sends every puppet again whenever a peer's `world_hello` has arrived on a new channel. A receiver drops
  all of the sender's puppets when the channel closes.
- A sender may send a puppet that has not changed again at any time; the web client does so every 5 s since
  2026-12-28, because a page that updates itself may have forgotten the other side's puppets and there is no message
  to ask for them. A receiver takes it as any other `world_actor`. A `world_actor_gone` that is lost is not repeated.

A puppet may have a **voice**: the sound of what the agent whose body it is just said, made on that player's computer.
Both players can hear it, each from where the puppet's head is, and each only if they have turned voices on.

- `world_voice_hears` says whether the sender's player listens. A side sends it when a peer's `world_hello` has
  arrived and whenever the player changes it, and repeats it every few seconds (the page: every 5), because a page
  that replaced itself with a newer build keeps the channel but not what it was told. Until a side has said
  `on: true` it is sent no `world_voice`, and after `on: false` what was on its way may stop in the middle. A page
  starts with voices muted.
- `world_voice` carries the sound in parts of at most 9000 bytes, as base64 in `data`. `say` numbers the things said
  by the sender; the parts of one come in order, `part` from 0 to `parts - 1`, and nothing else of that sender's voices
  comes between them. The whole is a WAV, MP3 or Ogg file of at most 2 MiB (2097152 bytes); a receiver decides by the
  bytes, not by a name. What is longer, a sender
  cuts at a pause into several, one after the other.
- **Both players hear a voice at the same moment.** A side that says `cues` in `world_voice_hears` keeps a voice whose
  parts are `cued` until its `world_voice_start`. Once it has all of it and can begin, or finds that it cannot play it,
  it answers with `world_voice_ready`. The sender, which decides when its puppets speak, waits for that (the page: 15
  seconds at most), sends `world_voice_start`, and both begin at its `at`: a moment by the
  receiver's clock, far enough ahead for the word to get there. The sender knows that clock and the way from
  `world_voice_echo`, sent a few times after the hello and then beside `world_voice_hears`. Without `at` (a side that
  does not say `here`, or a build from before) the receiver begins at once, and the sender half a round trip after it
  sent the word. Either way the receiver begins whatever else is heard there; what was sent before it of that puppet and never begun is dropped. After a
  hold, `world_voice_start` comes again with `from`. A `world_voice_start` may come before the last part: the voice
  then begins when it is whole. A player who mutes voices sends it for what the other side still waits for. None of
  this adds a version: a side from before says no `cues`, is sent voices without `cued`, and plays them as they come.
- A receiver plays a voice that is not `cued` once its last part is here, from the head of the sender's puppet `actor`, or in no place
  if it has no such puppet. It plays nothing of a voice with a part missing, out of order or malformed, or whose next
  part does not come within 10 seconds, and nothing while its player has voices muted.
- `volume` is how loud the agent set its own voice (`voice_set`): the receiver multiplies what it plays by it.
  Absent means 1. It adds no version: a build from before ignores it and plays the voice as it was made.
- A sender spreads the parts over frames (the page: two a frame), so that a voice does not hold up the world behind
  it on the same channel. Nothing is acknowledged or sent again.
- Only the voice of a puppet is sent. What an agent without a body says stays with its own player.
- A player who **slaps a puppet's head** silences it for both. Their page stops playing it at once and sends
  `world_hush`. For one of its own puppets, without `yours`: the receiver stops what it plays of it and gives up what
  it has of a voice under way. For the other side's, with `yours`: the receiver stops playing it, sends no more of
  what is on its way, stops the agent's turn where it can, and answers with a `world_hush` without `yours`. A side
  that does not know the message drops it: an older friend goes on hearing what was already sent to them.
- While either player speaks, agents' voices go on and are quieter, and come back after. Each page does that by
  itself, from what it hears at that moment: its own microphone, and the friend's voice as it arrives. Nothing is
  sent for it. (The page: down to a quarter in about a second once talk has gone on for 0.35 s, low for 0.9 s after
  its last sound, back in about 1.2 s.)
- No agent **begins** an answer while either player speaks. For that a page sends `world_speaking` with `on: true`
  when its player begins (the talk control is held, or the microphone hears them), again about every second while
  it goes on, and `on: false` once they have been quiet for about a second. A receiver takes `on: true` to last
  3 seconds at most unless it is said again, and waits for a microphone's sound 8 seconds at most. An answer that
  is under way does not wait. A side that does not know the message drops it. A build from before this cut a voice
  short for as long as either spoke, and still does on its own page.
- Either player can **hold what a puppet says** with the button over its head, and let it go on. The page the puppet
  belongs to keeps whether it is held. It sends `world_voice_pause` with `on` when that changes, and again about
  every 2 seconds while `on` is true; a receiver that hears nothing more of a held puppet for 7 seconds lets it go
  on. A player who presses over the other side's puppet has their page send the message with `yours`; the receiver
  holds or lets go its own puppet and answers with the message without `yours`, which is what holds. Each page
  stops its own sound where it is and keeps what arrives meanwhile behind it. Both go on from where the page it
  belongs to had got to, unless the voice was not `cued`: then each from its own place. A slap ends it, and so does the puppet leaving. A side that does not know the
  message drops it: there the voice goes on.
- A page says **whether each of its puppets is speaking**, so that the other side's rule scripts and agents can wait
  for it (`world.puppets()`, `puppet_list`, the event `puppet_voice`): `world_voice_state` with `voice` `queued` (it
  has something to say that has not begun: its voice is being made, or it waits for its turn), `speaking` (from its
  first sound to its last, the gaps between sentences included), `paused` (a player holds it) or `silent`. It is
  sent when that changes, and again about every 2 seconds while it is not `silent`; a receiver that hears nothing
  more of a puppet for 7 seconds takes it to be silent. A receiver also counts a puppet as speaking while it plays
  a `world_voice` of it. Nothing in the room depends on the message. A side that does not know it drops it; of a
  side that does not send it, a puppet is speaking only while its sound is heard.
- A message that is out of range is dropped whole, as every other. The name is text: a receiver must not interpret it.

### Rooms

The world on the wire is one room at a time, the same for both sides. A page may keep others, each with things,
physics and rule sets of its own, and put one of them in the world's place ([docs/ROOMS.md](../docs/ROOMS.md)).
None of that changes §3 to §5: the journey is a `world_reset`, a `world_physics` where the physics differ, and
`world_spawn`s, as a player clearing the room and building another would send them. `world_room` says what they mean.

- **Which room.** A side that knows of rooms sends `world_room` with the `room` it is in when the `world` channel
  opens, before its `world_hello`, and again about every 10 seconds. The room called `lobby` is the one every side
  starts in, and the only one a side without rooms has.
- **Joining.** The side whose world is replaced by a `world_join` (§4) is from then on in the room the other side
  last said, or in `lobby` if it said none.
- **Going.** The side that takes both players to another room sends `world_room` with `go: "leave"`, then the
  `world_reset` and what the room holds, then `world_room` with `go: "arrive"`. Between the two the receiver keeps
  nothing of what it hears as a change made by a player: it does not write down the reset as a removal, stops its own
  rule sets of the room that is left, and starts those it keeps for the new room after `arrive`. Should the channel
  close in between, the receiver is in the new room with what had arrived.
- **A side that never sent `world_room`** takes the messages of a journey for a clear and a new build, and would
  keep them as that. A side that knows of rooms therefore does not go anywhere while such a side is connected, and
  goes back to `lobby`, on its own, before it answers that side's `world_hello`.
- `name` is text for the players: a receiver must not interpret it.

## 9. Writing another client

This document, §3 of [README.md](README.md) (the quaternion encoding and `seq` comparison) and
[world-messages.schema.json](world-messages.schema.json) are meant to be enough. No other client exists yet, so expect to find gaps, and
correct them here. The web client's modules are free of the DOM and three.js and can be read as a reference:

| Part | Reference | Check yours against |
|---|---|---|
| Validating messages | [`messages.ts`](../web/src/world/messages.ts) | `WorldMessage` in the schema, and the accepted and refused cases in [`messages.test.ts`](../web/src/world/messages.test.ts) |
| Binary packets | [`stateCodec.ts`](../web/src/world/stateCodec.ts) | `world_state_packets` in [test-vectors.json](test-vectors.json): encoding `input` gives `hex`, decoding `hex` gives `decoded_bodies` |
| Replication (§3–§5) | [`worldStore.ts`](../web/src/world/worldStore.ts) | The scenarios in [`worldStore.test.ts`](../web/src/world/worldStore.test.ts); port the seeded random test at its end first, which exchanges random changes, reconnects and reloads and compares the two worlds |
| Asset chunks and transfer | [`chunkCodec.ts`](../web/src/world/assets/chunkCodec.ts), [`assetTransfer.ts`](../web/src/world/assets/assetTransfer.ts) | `world_asset_chunks` in [test-vectors.json](test-vectors.json); [`assetTransfer.test.ts`](../web/src/world/assets/assetTransfer.test.ts) |
| Checking assets | [`inspect.ts`](../web/src/world/assets/inspect.ts), [`glb.ts`](../web/src/world/assets/glb.ts), [`sniff.ts`](../web/src/world/assets/sniff.ts) | [`inspect.test.ts`](../web/src/world/assets/inspect.test.ts) |
| Rule sets, optional | [`rulesHost.ts`](../web/src/world/rules/rulesHost.ts), [`tableRules.ts`](../web/src/world/rules/tableRules.ts), [`sharedScript.ts`](../web/src/world/rules/sharedScript.ts) | [`rulesHost.test.ts`](../web/src/world/rules/rulesHost.test.ts), [`sharedScripts.test.ts`](../web/src/world/rules/sharedScripts.test.ts); the language is in the [guide](../docs/AGENT-WORLD-GUIDE.md#rules-that-run-in-the-room) |
| Simulation, streaming, events | [`worldRuntime.ts`](../web/src/world/worldRuntime.ts) | [`worldRuntime.test.ts`](../web/src/world/worldRuntime.test.ts) |

The schema cannot express five rules: the length of a quaternion, a capsule's height of at least twice its
radius, a torus's `tube` of at most its `radius`, the `part` of a `world_script` or `world_behaviors` below its
`parts`, and the 16 384 bytes.

A smallest useful client keeps a map of entities, follows §4 and §5, shows the poses it receives, answers every
`world_asset_need` with `world_asset_none`, shows the `shape` of what has a `model`, and lists no engine but `none` in its hello. The other side then simulates everything unless the room's engine is
`none` too.
