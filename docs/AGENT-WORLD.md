# Agent World — design

*Status 2026-12-27: design agreed in conversation; phases 1–2 being built. Nothing here has run on a
headset. This is outside the v1 milestones in [ARCHITECTURE.md](ARCHITECTURE.md) and changes none of them.*

## 1. What this is

A way for each player to bring their own AI agent (Claude Code, or any platform that speaks MCP)
into the lobby, talk to it, and have it build things in the room while both players are in it:
objects, assets, physics and rule sets. A game is assembled live, as data, and never needs a commit
or a GitHub Pages deploy.

Three parts:

| Part | Lives in | Job |
|---|---|---|
| **World protocol** | `web/src/world/`, `protocol/world.md` | A replicated set of entities, with pluggable physics, on two new data channels |
| **Lobby bridge** | `tools/lobby-bridge/` | A local program: MCP server towards the agent, WebSocket towards the player's own page |
| **Talk button** | page UI, wrist menu | Sends typed or spoken text to the player's agent, with what the player is pointing at |

The agent rides its owner's client. It is not a third peer, so the two-person limit of v1 is untouched.

```text
 agent (Claude Code, …) ──MCP──► lobby-bridge ──ws://127.0.0.1──► my page ══ world / world-state ══► friend's page
                                  (my PC)                           WorldStore                          WorldStore
```

## 2. Principles

1. **Data crosses the wire, code does not.** The friend's client only ever receives entities,
   physics settings and transforms, validated against hard limits. Anything an agent *writes* (rule
   scripts, custom physics) runs only on the machine of the player whose agent wrote it.
2. **Additive.** The frozen v1 protocol is unchanged. A client without the world ignores the two
   extra data channels (it binds channels by label), and a peer that never says `world_hello` simply
   has no world.
3. **Opt-in.** The page never contacts the bridge until its player turns the agent on, and it shows
   when the other player's agent has added things.
4. **Engine-neutral.** Entities describe bodies in engine-independent terms. Which engine simulates
   them is a room setting that can be swapped while the world is live (§5).
5. **Portable.** `web/src/world/types.ts` and the codecs are free of three.js and the DOM; they are
   the reference for the native client, where the same wire format applies.

## 3. Entities

The contract is [`web/src/world/types.ts`](../web/src/world/types.ts). An entity has an `id`, a pose
in the room frame (metres, +Y up, floor at y = 0), and optional components:

| Component | Meaning |
|---|---|
| `shape` | Primitive: box, sphere, cylinder, capsule, cone, torus |
| `material` | Colour, emissive, opacity, metalness, roughness |
| `body` | Puts it in the physics world: dynamic, fixed or kinematic; mass, bounce, friction, damping, gravity scale, sensor |
| `grabbable` | A player can pick it up and throw it |
| `label` | Floating text |
| `tags` | Handles for rule sets and agents |
| `model`, `sound`, `texture` | *Phase 4*, by asset hash |

Limits (enforced on send and on receive): 256 entities, 16 KiB per message, positions within ±30 m,
sizes 5 mm–20 m, bounded strings. Out-of-range input is rejected, never clamped silently on receive.

## 4. Replication

Two data channels, both opened by the host next to `control` and `avatar`:

- **`world`** (reliable, ordered, JSON): `world_hello`, `world_join`, `world_spawn`, `world_update`,
  `world_remove`, `world_reset`, `world_physics`, `world_own`, `world_event`.
- **`world-state`** (unreliable, binary, ≤ 30 Hz): poses and linear velocities of awake bodies, sent
  by whichever peer simulates them.

**Who simulates what.** Every entity has an `owner`, initially the side that spawned it. The owner
runs it in its physics engine and streams its state; the other side shows it interpolated and adds it
to its own engine as a kinematic body, so its own bodies collide with it. Ownership moves with
`world_own` when a player grabs an entity, or when a moving body a peer owns hits a resting one it
does not. Conflicts resolve by higher `seq`, then lower `peer_id`. When the friend leaves, the side that
remains owns everything, so nothing freezes in mid-air.

**Changes that cross.** Each side applies its own changes at once, so two can pass each other on the
wire. Every change carries a `rev` from a clock the two sides share (a Lamport clock), and each
component of an entity, each id and the physics keep the latest change only; on a tie the host's stands.
Both sides therefore end up with the same world, and changes to different components of one entity both
survive. The exact rules, which any other client must follow, are in
[protocol/world.md](../protocol/world.md) §5.

**Joining and reconnecting.** Both sides send `world_hello` with their entity count. The host's world
wins unless the host is empty and the guest is not (the host reloaded); the winner sends `world_join`
followed by its entities, and the other side swaps its world for them in one step. Until the two are in
sync neither side sends its own changes, and what the losing side changed in the meantime is replaced
with the rest of its world. Either player may change or remove any entity: this is a room for two
people who trust each other, and the limits are there against bugs and runaway agents, not against
the friend.

**Live updates.** The world must survive the page's automatic module swap: the two channels travel in
the peer handoff and the store's state, clock and stamps included, is handed to the incoming build.

## 5. Physics is pluggable and hot-swappable

Different games need different physics, so the engine is a room setting, not a build decision.

- `PhysicsConfig` = `{ engine, gravity, time_scale, floor, params }`, changed with `world_physics`.
- `PhysicsBackend` (in `types.ts`) is the only thing the runtime knows about an engine. Backends are
  registered by name with an async factory, so an engine's code or WASM is fetched only when a room
  first asks for it.
- **Swap procedure:** read every body's pose and velocity → dispose the old backend → create the new
  one → add the bodies back. Entities, ownership and the view are untouched; a swap mid-flight keeps
  the ball flying.
- Built in:

| Engine | What it is | Use |
|---|---|---|
| `none` | No simulation; bodies stay where they are put | Board games, static scenes |
| `simple` | Small in-house solver: gravity, floor, sphere and box contacts, bounce. No dependency. | Default; a ball, a few blocks |
| `rapier` | Rapier 3D (Rust → WASM), loaded on demand | Stacks, joints, real rigid bodies. The same engine is available natively for the Frame client. |

- Per-game variation without new code: gravity vector (zero-g, sideways), `time_scale` (slow motion,
  pause), per-body `gravity_scale`, damping and bounce, and engine `params`.
- **Custom engines (phase 5):** an agent-written backend, `engine: "script:<name>"`, runs in a sandbox
  on its owner's machine only. That side owns every body; the friend's client needs no engine at all
  and just plays back the stream. A peer that lacks an engine named in `world_physics` behaves the
  same way: it owns nothing and renders what it receives. `world_hello` lists each side's engines.

## 6. The bridge and its MCP tools

`tools/lobby-bridge/` is a Node program on the player's PC. Towards the agent it is an MCP server
(Streamable HTTP on `127.0.0.1`, and stdio for clients that launch it themselves). Towards the page it
is a WebSocket on `127.0.0.1`, accepting only the lobby's own origin plus a pairing token, like the
desktop agent. It holds no world state: every tool call is forwarded to the page, which applies it
through the same `WorldStore` calls a peer message uses.

| Tool | Does |
|---|---|
| `world_spawn`, `world_update`, `world_remove`, `world_clear` | Edit entities |
| `world_get` | Entities, physics, and where both players' heads and hands are |
| `world_set_physics` | Swap engine or change gravity and the rest |
| `world_events` | Recent contacts, grabs, sensor overlaps |
| `lobby_next_request` | Wait for the next thing the player said or typed (long poll) |
| `lobby_say` | Show a caption to the player (later: speak it) |
| `lobby_screenshot` | *Phase 3:* what the room looks like, so the agent can check its work |

Bridge ⇄ page messages are JSON: `{ id, op, args }` → `{ id, ok, result | error }`, plus unsolicited
`{ event }` from the page (world events, player requests).

## 7. Talking to the agent

A **Talk** control on the page and the wrist menu. Text typed (flat mode) or spoken (held button) is
queued in the bridge with context: who said it, what they were pointing at, their head pose. The
agent picks it up with `lobby_next_request`; a bridge adaptor can instead start an agent turn directly
(Claude Agent SDK). Speech is transcribed in the bridge with a local model, so the page stays light
and audio never leaves the PC. While the button is held, that audio does not go to the friend.

## 8. Phases

| # | Scope | State |
|---|---|---|
| 1 | World channels, store, validation, binary state codec, primitives, physics backends (`none`, `simple`, `rapier`) with hot swap, grab and throw | building |
| 2 | Bridge, MCP tools, page link, typed requests, captions | building |
| 3 | Push-to-talk speech, screenshots, wrist-menu controls | next |
| 4 | Assets: models, textures, sounds, by hash, sent peer-to-peer in chunks, cached | later |
| 5 | Rule sets: trigger tables, then sandboxed scripts and script physics on the owner's machine | later |
| 6 | Save and load a whole game as one bundle | later |

## 9. Open questions

- **Frame.** The bridge assumes a PC. With the headset's own Chromium drawing the lobby, the bridge
  must run on the Frame or be reached over the tailnet. Not investigated.
- **Cost on the headset.** Rapier WASM and a few hundred meshes have not been measured on a Frame;
  `simple` is the default for that reason.
- **Three or more peers.** Ownership and nid ranges assume two. Both need a rethink with multi-peer.
