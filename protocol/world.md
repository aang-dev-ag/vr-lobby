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
| `world_hello` | `v` (`1`), `peer_id`, `engines` (≤ 32 names), `entities` (count) | First message on the channel, from both sides (§4) |
| `world_reset` | `physics` | Drop every entity and take these physics settings. Also sent when a player clears the world |
| `world_spawn` | `entity` | Add an entity |
| `world_update` | `id`, `patch` | Change an entity. Each key replaces that component whole; `null` removes it; an absent key leaves it alone |
| `world_remove` | `id` | Remove an entity |
| `world_physics` | `physics` | Change the room's physics |
| `world_own` | `id`, `peer_id`, `seq` (`1..4294967295`) | `peer_id` now simulates the entity (§3) |
| `world_event` | `event` | Something happened that the other side should know of |

Receivers validate every message against the limits below and **drop it whole** if anything is out of
range; nothing is clamped. Unknown fields inside `entity`, `patch`, `physics` and `event` are out of
range too. Messages about an unknown `id` are ignored. Applying a message never sends one.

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
| `body` | object | See below. Needs a `shape`, which is its collider |
| `grabbable` | boolean | A player can pick it up |
| `label` | object | `text` (1–200 characters), `size` (`0.01..2` m), `color` |
| `tags` | list | ≤ 8, same pattern as `id` |

The first six are required in `world_spawn`. A `patch` may hold the others and `pos` and `rot` (not
`null`), and also `linvel` (m/s) and `angvel` (rad/s), each axis within ±300. Velocities launch or stop
the body once; they are not part of the entity.

A `world_update` that would leave a `body` without a `shape` is dropped.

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

A room holds at most **256** entities. A `world_spawn` beyond that is dropped.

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

1. When `world` opens, each side sends `world_hello` with the number of entities it has.
2. Once a side has sent its hello and received the other's, it knows whose world stays, from those two
   counts: **the host's, unless the host has 0 entities and the guest has some** (a host that reloaded).
3. The winner sets every ownership `seq` to 0 and sends `world_reset`, then one `world_spawn` per
   entity, with the current `owner`.
4. Neither side sends anything else before this. The winner may from step 3 on, the other side once it
   has received the `world_reset`. What it changed in between is replaced along with the rest of its world.

A second `world_hello` on the same channel means that its sender started over: answer with a new hello
and repeat from step 2.

## 5. Simultaneous changes

Changes are applied in the order they arrive, so two changes to the same thing that cross on the wire
need a rule:

- **Same `id` spawned by both:** the entity whose `creator` is lower stays, on both sides. (A client
  that generates ids should make them differ by side. The web client numbers them odd for the host and even
  for the guest.)
- **Ownership:** §3.
- **Anything else** (two updates of one component, two physics settings, a clear and a spawn) has no
  rule in v1. The two sides can then differ until the next change to the same thing.
