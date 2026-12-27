# vr-lobby World Protocol v1

The wire format of the **agent world**: a replicated set of entities that the players' AI agents build
in the room, on two data channels next to `control` and `avatar`. What it is for:
[docs/AGENT-WORLD.md](../docs/AGENT-WORLD.md). It adds to the frozen [v1 protocol](README.md) and changes
nothing in it. JSON Schema: `WorldMessage` and `WorldStatePacket` in [schema.json](schema.json);
byte-exact packets: `world_state_packets` in [test-vectors.json](test-vectors.json).

| Channel | Opened by | Options | Carries |
|---|---|---|---|
| `world` | host | `{ ordered: true }` | UTF-8 JSON messages, ≤ 16 384 bytes each |
| `world-state` | host | `{ ordered: false, maxRetransmits: 0 }` | Little-endian binary packets, ≤ 30 Hz |

A guest binds channels by label and ignores labels it does not know, so a client without the world is
unaffected. A peer that never says `world_hello` has no world: send it nothing but the hello.

Peers: `0` is the host, `1` the guest. World v1 has no others.

## 1. Messages (`"world"`)

| `type` | Fields | Meaning |
|---|---|---|
| `world_hello` | `v` (`1`), `peer_id`, `engines` (≤ 32 names), `entities` (count) | First message on the channel, from both sides, once (§4) |
| `world_join` | `rev`, `physics`, `entities` (count) | From the side whose world stays: its physics, and how many `world_spawn`s follow (§4) |
| `world_spawn` | `rev`, `entity` | Add an entity |
| `world_update` | `rev`, `id`, `nid`, `patch` | Change an entity. Each key replaces that component whole; `null` removes it; an absent key leaves it alone |
| `world_remove` | `rev`, `id` | Remove an entity |
| `world_reset` | `rev` | A player cleared the world: remove every entity. Physics stay |
| `world_physics` | `rev`, `physics` | Change the room's physics |
| `world_own` | `id`, `nid`, `peer_id`, `seq` (`1..4294967295`) | `peer_id` now simulates the entity (§3) |
| `world_event` | `event` | Something happened that the other side should know of |

`rev` (`1..4294967295`) says when a change was made; §5 says which change stands when two cross. The
`nid` in `world_update` and `world_own` says which entity is meant when an `id` has been used again.

Receivers validate every message against the limits below and **drop it whole** if anything is out of
range; nothing is clamped. Unknown fields inside `entity`, `patch`, `physics` and `event` are out of
range too. Applying a message never sends one.

### Entity

| Field | Type | Limits |
|---|---|---|
| `id` | string | `^[a-z0-9][a-z0-9_-]{0,47}$`, unique in the room |
| `nid` | integer | Network id for `world-state`, allocated by the creator: host `1..32767`, guest `32768..65534` |
| `creator` | peer | The side that spawned it; never changes |
| `owner` | peer | The side that simulates it |
| `pos` | `[x, y, z]` | Room frame, metres, +Y up, floor at `y = 0`; each within ±30 |
| `rot` | `[x, y, z, w]` | Unit quaternion; a length within 0.1 of 1 is accepted and normalised |
| `scale` | number | `0.01..20`, default 1 |
| `shape` | `{ kind, size }` | See below |
| `material` | object | `color`, `emissive` (`^#[0-9a-f]{6}$`); `opacity`, `metalness`, `roughness` (`0..1`) |
| `body` | object | See below. Its collider is the `shape`; a sender must not make a body without one |
| `grabbable` | boolean | A player can pick it up |
| `label` | object | `text` (1–200 characters), `size` (`0.01..2` m), `color` |
| `tags` | list | ≤ 8, same pattern as `id` |

The first six are required in `world_spawn`. A `patch` may hold the others and `pos` and `rot` (not
`null`), and also `linvel` (m/s) and `angvel` (rad/s), each axis within ±300. Velocities launch or stop
the body once; they are not part of the entity.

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

A room holds **256** entities: a side that has that many must not spawn more. As both sides can reach the
limit at the same moment, a receiver accepts up to 512 and drops a `world_spawn` only beyond that.

### Physics

| Field | Range | Default |
|---|---|---|
| `engine` | `^[a-z0-9][a-z0-9:_-]{0,63}$` | required |
| `gravity` | `[x, y, z]` m/s², each within ±100 | required |
| `time_scale` | `0..4` | 1 |
| `floor` | boolean | true |
| `params` | ≤ 16 engine settings | none |

An `engine` the receiver does not have is still accepted: it then simulates nothing and shows what it
receives.

### Event

`name` (same pattern as `id`; `contact`, `enter`, `leave`, `grab`, `release`, or a rule set's own), and
optionally `id`, `other`, `peer_id` and `data`.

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

- **Size:** `5 + 19 × count` bytes exactly. Senders keep a packet within **1100 bytes** (57 bodies) and
  split longer lists; every packet gets its own `seq`.
- Receivers drop a packet with another `magic_ver`, a length that does not match `count`, or a `nid` of
  0 or 65535. They skip bodies whose `nid` they do not know or whose `owner` is not the sender.
- Compare `seq` with the wrap-aware rule in README.md, **per body**: the packets of one tick may arrive
  in any order, and each holds different bodies.
- When a body comes to rest, send it a few more times with `sleeping` set (any one packet may be lost),
  then leave it out while it stays there.

## 3. Ownership

The owner runs an entity in its physics engine and streams its state. Both sides keep a `seq` per
entity, 0 when it is spawned.

- To take an entity over: add 1 to its `seq`, set `owner` to yourself, send `world_own`.
- On receiving `world_own`: accept it if its `seq` is higher than yours, or equal and its `peer_id` is
  lower than the current `owner`. Otherwise ignore it: the sender will receive the claim that beat it.
- When the peer leaves, the side that remains owns everything.

## 4. Joining

1. When `world` opens, each side sends `world_hello` with the number of entities it has. There is one
   hello per side and channel; ignore any further one.
2. Once a side has sent its hello and received the other's, it knows whose world stays, from those two
   counts: **the host's, unless the host has 0 entities and the guest has some** (a host that reloaded).
3. The winner sends `world_join`, then one `world_spawn` per entity with its current pose and `owner`.
   The join has `rev = clock + 1`; its spawns all have the join's `rev + 1`, which is then the winner's
   clock.
4. The other side collects the spawns and, once it has as many as the join announced, replaces its whole
   world with them in one step, whatever the stamps say. If another kind of message arrives first, an
   invalid spawn was dropped: go ahead with the rest.
5. Both sides now forget their earlier stamps, removals and ownership `seq`s, and hold the same:
   physics and clear are stamped `(join rev, winner)`, each entity and all its components
   `(join rev + 1, creator)`, and every ownership `seq` is 0. The side that joined sets its clock to at
   least the join's `rev + 1`.

Neither side sends anything but the hello before this. The winner may from step 3 on, the other side
after step 4. What the other side changes until then is applied locally, not sent, and replaced along
with the rest of its world.

If a client loses its world while the channel stays open, it has to reconnect.

## 5. Which change stands

Each side applies its own changes at once, so changes cross on the wire. These rules are normative: with
them both sides end up with the same entities and physics, whatever crossed.

**Clock.** Each side keeps a counter, 0 at first. A change made here has `rev = clock + 1` and sets the
clock to it. On receiving any `rev`, set `clock = max(clock, rev)`.

**Stamp.** A change is stamped `(rev, peer)`, where `peer` is the side that sent the message, or for a
`world_spawn` the entity's `creator`. Stamp A beats stamp B if its `rev` is higher, or if the `rev`s are
equal and its `peer` is lower.

**What is stamped.** The physics; the last `world_reset`; and per entity its spawn and, separately, each
of `pos`, `rot`, `scale`, `shape`, `material`, `body`, `grabbable`, `label` and `tags`. A component that
was not changed since the spawn has the spawn's stamp, also if the entity does not have it. Poses from
the simulation (§2) have no stamp and change none.

| Message | Applies if its stamp beats |
|---|---|
| `world_spawn` | The last reset, the removal of that `id` if there was one, and the spawn of the entity that has the `id` now, if any. That entity is then replaced, components and ownership included |
| `world_update` | For each key in the patch on its own, that component's stamp. Keys that do not are left out, the others apply. `linvel` is held against the stamp of `pos` and `angvel` against that of `rot`, as they were before this patch, and neither has a stamp itself |
| `world_remove` | The spawn of the entity. Remember the removal's stamp |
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

Two agents that spawn the same `id` at the same moment lose one of the two entities. A client that
generates ids should therefore make them differ by side; the web client numbers them odd for the host and
even for the guest.
