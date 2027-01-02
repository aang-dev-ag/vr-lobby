# World physics

The engines of the [agent world](AGENT-WORLD.md): what each one does, how a room changes from one to another while it
is running, how a script moves things without an engine, and how to add an engine. The settings themselves (`engine`, `gravity`, `time_scale`, `floor`, `params`) and the
fields of a `body` are specified in [protocol/world.md](../protocol/world.md#physics).

*Status 2026-12-27: tested under vitest and Node. Nothing here has run on a headset.*

The usual engine, which a room has until somebody chooses another, is [`box3d`](#box3d-the-usual-engine) since
2027-01-02. Before, it was `simple`.

## The engines `none`, `simple` and `rapier`

| | `none` | `simple` | `rapier` |
|---|---|---|---|
| What it is | No simulation | A small solver of our own | [Rapier 3D](https://rapier.rs), Rust compiled to WebAssembly |
| Use it for | Board games, scenery | A ball, a few blocks | Stacks, many contacts, exact shapes |
| Code | `noneBackend.ts` | `simpleBackend.ts` | `rapierBackend.ts` |
| Loaded | With the page | When a room first asks for it | When a room first asks for it: about 4.3 MB, about 1.7 MB gzipped |
| Contacts and sensors | Never reported | Yes | Yes |
| Steps | – | Fixed, 1/120 s, poses blended between the last two | The frame's time in equal parts of at most 1/90 s |
| Simulated time per frame, at most | – | 133 ms | 89 ms |
| Fast bodies | – | Contacts are looked for as far ahead as a body can move in a step | Rapier's continuous collision detection |
| Speed limit | – | 100 m/s; spin 60 rad/s, for spheres 400 | None |

Simulated time beyond the limit is dropped: the world slows down rather than jump. It takes a very low frame rate or
a `time_scale` near 4 to get there. The runtime also never passes on more than 0.1 s of real time at once.

`none` keeps each body's velocity without acting on it, so that a ball in flight carries on after a change to `none`
and back. A thing that is let go of under `none` is put down, not thrown.

### Shapes

| Shape | `simple` | `rapier` |
|---|---|---|
| `sphere` | Exact, and rolls | Exact |
| `box` | Exact | Exact |
| `cylinder` | Its bounding box: stands and tumbles, does not roll | Exact |
| `capsule` | Its bounding box: does not roll | Exact |
| `cone` | Its bounding box: the tip is as wide as the base | Exact |
| `torus` | Its bounding box: no hole | A ring of 12 capsules: small things pass through the hole |

`scale` applies to the collider as well as to what is drawn. For pointing at things and reaching for them, every shape
but the sphere counts as its bounding box, whatever the engine.

### Materials

| Property | Two bodies | A body on the floor |
|---|---|---|
| `restitution` (bounce) | The higher of the two | The body's own |
| `friction` | The lower of the two | The body's own |

Both engines combine them in the same way, so that a change of engine keeps the feel. In `simple`, impacts slower than
0.2 m/s do not bounce. `mass`, damping and `gravity_scale` apply to dynamic bodies only.

### `params`

| Engine | Name | Range | Default | Effect |
|---|---|---|---|---|
| `simple` | `iterations` | 1–32 | 8 | Solver passes per step: more makes stacks steadier and costs time |
| `simple` | `rolling_resistance` | 0–1 | 0.02 | Brings rolling balls to rest; 0 lets them roll on |
| `rapier` | `iterations` | 1–32 | 4 | As above |

A value out of range is moved into it, a value of the wrong type counts as the default, and names an engine does not
know are ignored.

### Rest

A body that hardly moves falls asleep: it costs little and is no longer sent to the other side. In `simple` that is
after half a second below 0.03 m/s and 0.15 rad/s; `rapier` uses its own rule. A touch by something that moves, an
`update` of its `pos`, `rot` or velocities, and any change of the physics settings wake it.

### Sensors

A body with `sensor: true` stops nothing and reports `enter` and `leave`. A `fixed` or `kinematic` sensor is what goals
and zones need; a `dynamic` one falls through everything, the floor included. Two `fixed` bodies never report each
other. What the events mean: [protocol/world.md](../protocol/world.md#6-events).

### The floor and lost bodies

`floor` is an endless plane at `y = 0`, solid from there down in `simple` and a slab 10 m thick
and 1 km wide in `rapier`, so a body that
starts slightly inside is pushed up. It is on unless set to `false`, and touching it is not reported.

A dynamic body that gets further than 30 m from the origin on an axis, or below `y = -5`, is brought back by its owner:
half a metre from the middle, 0.3 m above the floor, at rest. With `floor: false`, everything loose therefore keeps
falling and coming back, unless something else catches it.

## Cost

Time per frame of 1/72 s, for a number of bodies:

| Bodies | `simple` | `rapier` |
|---|---|---|
| 30 | 0.20 ms | 0.29 ms |
| 100 | 0.37 ms | 0.74 ms |
| 250 | 1.3 ms | 2.6 ms |

**These are for comparing the two engines only.** They come from a single run under Node on a build machine. They are
not headset numbers, and none exist; at 72 Hz, a headset's whole frame is 13.9 ms.

## `box3d`, the usual engine

Added as a trial on 2026-12-31, and the usual engine since 2027-01-02, by the owner's decision: [Box3D](https://github.com/erincatto/box3d), C compiled to
WebAssembly. Since later that day the page builds it itself from Box3D's main branch of 2026-12-15, newer than its one release,
with only what is used here ([`physics/box3d/`](../web/src/world/physics/box3d/README.md)). The code is `box3dBackend.ts`. Only the page has it: with a peer that does not list it, the page that
does simulates the room alone. A room saved with exactly the usual physics of before is given `box3d` once in each
browser (`renewPhysics` in `savedRoom.ts`); one with settings of its own keeps its engine.

*Tested under vitest and Node, and the built chunk was loaded and stepped once in headless Chromium. Not run in a room,
between two machines, or on a headset.*

| | `box3d` |
|---|---|
| Loaded | When a room first asks for it: 560 kB of WebAssembly, about 215 kB gzipped. It needs no cross-origin isolation |
| Steps | As `rapier`: the frame's time in equal parts of at most 1/90 s. While more than 100 bodies are awake, parts of at most 1/50 s, so that a frame at 60 Hz or faster is one step |
| Shapes | `sphere`, `box`, `capsule` exact. `cylinder` and `cone` are convex hulls with 16 sides. `torus` is a ring of 12 capsules |
| Bounce | The higher of the two, as in the other engines. Impacts slower than 0.2 m/s do not bounce |
| Friction | **The geometric mean of the two, not the lower.** Box3D could be told otherwise; games were tuned with this. The floor has friction 0.6, so a body with the default 0.6 slides as in the other engines; a slippery one slides less far (0.1 acts as 0.24), a rough one further |
| Fast bodies | Continuous against `fixed` bodies and the floor. A body given a speed of 4 m/s or more, as by a throw, is also continuous against `kinematic` and dynamic bodies, but not against another such body |
| `params` | `settle` (0 or 1; by itself from 1000 dynamic bodies on): see below. `substeps` (1–16, default 4): solver sub-steps per step. `rolling_resistance` (0–1, default 0.0015, with which a ball rolls about as far as in `simple`) |
| Numbers | Single precision |

It passes every test in `physics.test.ts` that `simple` and `rapier` have to pass.

Measured against the others in a single run under Node on a build machine, on 2026-12-31. Time per frame of 1/72 s for
a pile of mixed shapes while it falls and settles (the first 2 s), stepping and reading every body:

| Bodies | `simple` | `rapier` | `box3d` |
|---|---|---|---|
| 30 | 0.36 ms | 0.91 ms | 0.45 ms |
| 100 | 0.99 ms | 1.82 ms | 1.29 ms |
| 250 | 2.82 ms | 4.29 ms | 2.98 ms |

In a dense pile of boxes of 0.2 m, measured in the same way on 2027-01-02, `box3d` against `simple`: 250 bodies 1.9 ms
against 11.6, 500 bodies 3.8 against 42, 2000 bodies 18 against 338. 15 000 bodies at rest cost `box3d` 1.3 ms.

Later that day a crowd got its single step a frame, and poses came to be read from the move events. The same kind of pile
(boxes of 0.2 m, first 2 s, 72 Hz, Node on a cloud machine), before and after, mean and 95th percentile in ms per frame:

| Bodies | Before | After |
|---|---|---|
| 100 | 0.37, 0.9 | 0.34, 0.8 |
| 250 | 1.0, 2.5 | 0.6, 1.4 |
| 500 | 2.5, 4.8 | 1.2, 2.5 |
| 2000 | 10.6, 21 | 9.6, 11.5 |

With Box3D built by the page, in the same pile after that, mean and 95th percentile: 100 bodies 0.2, 0.7; 500 bodies 0.85,
1.8; 2000 bodies 5.3, 7.7.

What else was tried, with the bare engine: fewer solver sub-steps saved nothing worth having and let piles sink deeper. The
threaded build of `box3d.js` with 4 threads took the steps of 2000 bodies from 13 to 6 ms, and with 2 threads those of 500
from 2.0 to 1.9. Threads need a cross-origin isolated page, which GitHub Pages cannot serve by itself.

**Other engines**, in a pile of 0.1 m bodies that never sleep, one step a frame, mean ms (Node, same machine, 2027-01-02):

| | 500 boxes | 2000 boxes | 2000 balls |
|---|---|---|---|
| Box3D, main of 2026-12-15 | 1.6 | 8 | 5.4 |
| Box3D 0.1.0 | 2.7 | 12.5 | 7.8 |
| Rapier 0.21, SIMD build | 3.3 | 16 | 20 |
| PhysX (`physx-js-webidl` 2.9.1) | 5.3 | 41 | 9 |
| Jolt (`jolt-physics` 1.1.2) | 6.4 | 42 | 19 |

The box piles of PhysX and Jolt slumped while the others stood, so their box numbers are a rough comparison.

**Physics on the graphics card** (looked into on 2027-01-02, not built; numbers are the projects' own). The room is drawn with
WebGL, which has no compute shaders, and WebGPU in a headset session was behind a flag in Chrome when last researched. Poses would so be computed with WebGPU, read back a frame or
more late, and sent to WebGL again. [three-avbd](https://github.com/sbobyn/three-avbd) (MIT, TypeScript) is the closest fit: on an Apple M4 Max about 1.5 to 3.4 ms a step
for 1000 bodies and for 10 000 alike, so it gains only with thousands, and the time comes out of the card that draws the
headset's picture. [Nexus](https://github.com/dimforge/nexus) (Rust, by Rapier's authors) calls itself under heavy development and missing many features. The network ends before that: a moving body is
19 bytes 30 times a second, so at most 1000 are sent each time (`MAX_SENT_BODIES`), and more take turns.

**In a crowd, what lies still is fixed** (2027-01-02; `settling` in [`shim.c`](../web/src/world/physics/box3d/shim.c)). Box3D puts a pile to sleep and wakes it
as a whole, so one shot at a pyramid of 10 416 blocks had all of them simulated, for as long as any of them moved. From 1000 dynamic bodies on, each body that has been still for
a quarter of a second becomes a fixed one. It is free again when something fast is about to reach it (a stretch of its way ahead, wider the faster it
is), when what it touched moves away, or when the page changes it or its neighbor. What is hit so pushes against the blocks behind it a little
less than it would, and a body that is freed may report a touch a second time. A pyramid of blocks of 0.2 m, 0.05 m apart, hit by balls of 200 kg at 45 m/s, one a second, ms per step
(Node on a cloud machine, others running beside it):

| | Everything wakes | What lies still is fixed |
|---|---|---|
| Standing | 0 | 0 |
| One ball of 500 kg at 60 m/s, the first second | 70 | 43 |
| Six balls of 200 kg, each second's median | not run | 17 to 39 |
| Six seconds after the last | 62 | 3 |

After six such shots 5400 blocks had moved, 2 had nothing under them and 1 stood in another. The gap between the blocks of a row matters too: touching sideways, they cost half as much again.

**A room too heavy for a frame** goes on in a thread of its own (2027-01-02), so that the picture never waits for the physics.
Over 1.5 ms a frame on average, or 5 ms once, `box3dWatched.ts` starts a worker with the same engine, and the
bodies move over as they do between two engines. From then on (`box3dDetached.ts`) each frame shows what there is, and the next
step is asked for once the last has come back. Time the engine cannot keep up with is dropped: the room runs in even slow
motion. What is thrown or hit shows a frame or so later than on the page's thread, which is why light rooms stay there, and why the
room comes back after five seconds of steps under 0.4 ms. Where no worker starts, all stays on the page's thread. Only `box3d` does this.

The world's work on the page per frame (physics, poses, packets; no drawing), a falling pile of 0.1 m boxes over 6 s, headless Chromium
on a cloud machine, median ms and frames a second:

| Boxes | On the page's thread | On its own |
|---|---|---|
| 2000 | 0.5, p95 21; 53 | 0.5, p95 2.5; 58 |
| 5000 | 144; 7 | 3.7, p95 6.6; 59 |
| 10 000 | not run | 6.7, p95 12.7; 54 |

Putting thousands of things into the room at once still costs one or two long frames (5000: about 160 ms).

These are not the numbers of the table under [Cost](#cost), which were measured in another way, and they are not
headset numbers. A tower of 20 cubes stands in `rapier` and in `box3d` alike: both let it sink by 5 mm per cube, and
neither lets it lean by more than 4 mm. `simple` drops a tower of 10.

What is open: whether the gain holds in a browser and on a headset, how the page's copy and a native copy would agree,
and that upstream supports "64-bit desktop platforms" only, which WebAssembly is not.

## How hot swap works

A room changes its engine when an agent calls `world_set_physics`, or when the friend's side sends `world_physics`. The
code is in [`worldRuntime.ts`](../web/src/world/worldRuntime.ts) (`applyPhysics`, `finishSwap`).

1. **The new settings are given to the engine that is running.** If `engine` is the same, that is all: gravity or
   `time_scale` change at once.
2. **The new engine is requested, and the old one keeps stepping** until it is ready. The status is `loading`. If
   another change arrives meanwhile, only the last one counts, and an engine that finishes loading too late is disposed.
3. **At the start of the next frame** the runtime reads the pose and velocities of every body it simulates, disposes the
   old engine, configures the new one and adds all bodies to it. The status is `ready`.

Each side does this by itself when the settings reach it. The two need not finish together, because each body has one
owner, whose packets say where it is. Bodies of the friend's that this side simulates as well (below) are read and
added again like its own.

## Who simulates a body

Each body has an owner, and only the owner sends its states. If both pages run the room's engine, the other page
simulates the owner's `dynamic` bodies too, as dynamic bodies in its own engine, so that they move and can be hit
without waiting for the network. Each state received corrects that copy: a part of the way, or all the way if it is
far off. What is shown does not jump with the correction but drifts there in about a third of a second
([`easing.ts`](../web/src/world/easing.ts)). A body that rests for its owner is put asleep at that pose and kept there.
The code is `predictable`, `reconcile` and `readPredicted` in [`worldRuntime.ts`](../web/src/world/worldRuntime.ts), and the rules are in
[protocol/world.md](../protocol/world.md#3-ownership).

Played back about 100 ms late, as `kinematic` bodies, are: a thing in the friend's hand, a `kinematic` body the friend's
side moves, and everything on a page that runs `none` or lacks the room's engine. They are played back by when each
packet was due to be sent, told from its number, and not by when it came: the network holds some back for longer than
others ([`playback.ts`](../web/src/world/playback.ts)). When the friend lets go of a thing, this page goes on from their
newest packet, and what is shown makes up the 100 ms in flight.

When a body of this side hits one of those copies, the engine resolves the hit between two dynamic bodies, and this
side takes the other body over as it is. Unverified on two real machines as of 2026-12-27.

| Kept | Not kept |
|---|---|
| Entities, ids, owners, what is drawn | Sleep: every body is awake again for a moment |
| Position, rotation, speed and spin of moving bodies | What the solver knew about its contacts, so a tall stack may settle slightly |
| What a player is holding | |
| Which bodies overlap which sensors | |

**Contacts after a swap.** The new engine finds everything that touches as if it were new. For 0.25 s the runtime
therefore reports no `contact`, and an overlap that was there before is not reported as a second `enter`. An overlap
that the new engine has not found by then ends with a `leave`. Two consequences: a real first touch within that quarter
of a second goes unreported, and a change to `none` ends every overlap.

**When a side does not have the engine.** An agent cannot choose an engine that its own player's page lacks: the call
is refused with `invalid`. The friend's page may lack it, or fail to load it. Then:

- That page changes to `none`, reports the status `unavailable`, and simulates nothing except what its player is holding.
  It shows what the other side sends.
- If its `world_hello` did not list the engine, the other side takes over all dynamic bodies and carries on the throws
  of that player.
- If the engine was listed but **failed to load** there (a broken download, say), the page takes it off its list and
  tells the other side with `world_engines`, which then takes over in the same way. Agents on the page that failed are
  refused that engine from then on. When the physics are set to it again by the other side the load is tried again, and
  if it works the engine is back on the list.

## Motion by a script

An agent can make physics of its own without adding an engine: a [script](AGENT-WORLD-GUIDE.md#the-script) computes where
things are and calls `world.setPose(id, pos, rot?)` on every tick, up to 30 times a second. It works under every engine.
Under `none` the script is all the physics there is; under `simple` and `rapier` it shares the room with loose bodies.
There is no engine name for it, and the friend's side needs nothing to take part: it sees poses, like those of any moving
body. The code is `drive` in [`worldRuntime.ts`](../web/src/world/worldRuntime.ts).

| Question | Answer |
|---|---|
| What can be moved | Bodies of type `kinematic`, and entities without a `body` |
| What is refused | `dynamic` and `fixed` bodies (use `update` with `linvel` or `pos`), a thing in either player's hand, an unknown id, numbers that are not finite. Nothing happens and nothing is logged. The script is told the real pose, so that its next `world.get` is right |
| How it moves | It is shown 45 ms behind the poses, between the two around that time and on a curve through them: ticks do not show as steps, and its speed is even at any frame rate (`web/src/world/drivePath.ts`). A pose counts for the tick it answers; while a script's answers come a frame late or more, it is shown up to 60 ms further behind. A jump of more than 1 m is made at once. A position beyond ±30 m is moved to the edge |
| What the script reads back | The pose it set last, not the point on the way there |
| Pushing | With `simple` or `rapier`, a driven body pushes dynamic ones, and sensors notice it. It is not pushed back. It passes through `fixed` and other `kinematic` bodies |
| When the calls stop | After 0.15 s without one, it rests where it is, and its last poses are sent |
| What ends it early | A player who takes the thing, or an `update` with `pos` or `rot` |

**Who owns it.** Driving a thing makes this side its owner, as grabbing does, and it is then sent on `world-state` like a
moving body. The friend sees it about 100 ms late. Two rules keep a script from fighting a player. It moves nothing that is
held. And it waits 250 ms after the friend's side claimed or moved a thing, because their claim arrives before the event
that says they hold it. If scripts on both sides drive the same thing, they take it from each other; let one of them do it.

An example, a pendulum: [guide](AGENT-WORLD-GUIDE.md#motion-and-physics-of-your-own).

**A script or an engine?** A script is loaded by an agent into a running room, is limited to 30 ticks a second and to the
time its worker gets, and has to find collisions itself. An engine is part of the page, runs every frame, and moves
`dynamic` bodies, but has to be built and deployed.

## Adding an engine

An engine is an object with the `PhysicsBackend` interface of [`types.ts`](../web/src/world/types.ts), registered under a
name. Nothing else in the page has to change: store, view and protocol do not know which engine runs.

### The interface

| Member | Must do |
|---|---|
| `engine` | The registered name |
| `configure(config)` | Take new settings at any time. Shortly before a swap it also gets the settings meant for the next engine: ignore `params` you do not know. Wake sleeping bodies |
| `addBody(id, body, shape, scale, pose)` | Add a body with the pose **and velocities** in `pose`, which has to be copied. If the id exists, replace the body, without reporting again what it already touches. A dynamic body with `pose.sleeping` and no velocity starts asleep |
| `removeBody(id)` | Remove it; an unknown id is no error |
| `setPose(id, pos, rot)` | Dynamic or fixed: teleport, and keep the velocities. Kinematic: move there within the next step, pushing what is in the way; called every frame for things in a hand and for bodies of the friend's that are played back |
| `setVelocity(id, linvel, angvel)` | Set both and wake the body. Dynamic bodies only |
| `applyImpulse(id, impulse)` | Push a dynamic body, in N·s. Not called by the runtime today |
| `step(dtSec)` | Advance by this much *real* time (0 to 0.1 s). Apply `time_scale` and choose the step size yourself |
| `readBody(id, out)` | Write all five fields of the pose into `out`; `false` for an unknown id |
| `drainContacts()` | What began to touch (`contact`), and entered or left a sensor (`enter`, `leave`), since the last call. Not the floor. May return the same empty list each time |
| `dispose()` | Free everything. Also called on an engine that was made and never used |

The factory passed to `registerPhysicsBackend(name, factory)` is asynchronous, so import large code inside it, as
`rapierBackend.ts` does. If it rejects, that side counts as lacking the engine. A name is 1–64 characters of `a-z`,
`0-9`, `:`, `_` and `-`, starting with a letter or digit.

### What replication depends on

- **Only move what you were given as `dynamic`.** Things in a hand and bodies that are played back are added as
  `kinematic` and must be exactly where `setPose` puts them.
- **Leave a sleeping body where it is.** A body that rests on the friend's side is added asleep at that pose. It has to
  stay there until something wakes it, even where nothing holds it up on this side. If it moves, the runtime puts it back.
- **Report `sleeping` truthfully.** A body that never sleeps is sent 30 times a second for ever. One that is reported
  asleep and still moves is neither shown nor sent: report it awake as soon as it moves.
- **Report `contact` between two dynamic bodies, and between a dynamic body and a kinematic one.** That is how the
  runtime learns that a ball hit something of the friend's, and takes that over.
- **Pair every `enter` with a `leave`**, and report a `contact` once per touch, not once per step.
- **Keep poses finite.** The runtime puts a body whose position is not a number back in the middle, which looks like a
  fault, and is one.
- **Register before the connection is made.** The names go out in `world_hello`, once. A later one works on this side,
  while the friend's page believes it is missing and takes all bodies over.
- Two copies need not agree exactly: the owner's states correct the other side's copy up to 30 times a second, so an
  engine need not be deterministic. The closer the two run, the less of the correction shows.

### A complete example

An engine in which everything dynamic sinks slowly and lands. It ignores collisions, and it is the whole of what an
engine needs. It is registered and run by
[`exampleBackend.test.ts`](../web/src/world/physics/exampleBackend.test.ts), which also checks that this copy is the
same.

```ts
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody } from '../types.ts';
import { shapeBoundingRadius } from '../shapeMath.ts';
import { copyBodyPose, makeBodyPose } from './noneBackend.ts';
import { registerPhysicsBackend } from './registry.ts';

interface Bubble {
  type: WorldBody['type'];
  radius: number;
  pose: BodyPose;
}

/** Every dynamic body is a bubble: it sinks slowly at a constant speed, lands, and passes through the others. */
function createBubbleBackend(config: PhysicsConfig): PhysicsBackend {
  const bodies = new Map<string, Bubble>();
  let timeScale = 1;
  let floor = true;
  let speed = 0.2;

  const backend: PhysicsBackend = {
    engine: 'bubble',
    configure(next) {
      timeScale = next.time_scale ?? 1;
      floor = next.floor ?? true;
      speed = typeof next.params?.speed === 'number' ? next.params.speed : 0.2;
      for (const { pose } of bodies.values()) pose.sleeping = false;
    },
    addBody(id, body, shape, scale, pose) {
      const own = makeBodyPose();
      copyBodyPose(pose, own); // The caller goes on using `pose`.
      bodies.set(id, { type: body.type, radius: shapeBoundingRadius(shape, scale), pose: own });
    },
    removeBody: (id) => void bodies.delete(id),
    setPose(id, pos, rot) {
      const pose = bodies.get(id)?.pose;
      if (!pose) return;
      pose.pos = [...pos];
      pose.rot = [...rot];
      pose.sleeping = false;
    },
    setVelocity(id, linvel, angvel) {
      const body = bodies.get(id);
      if (body?.type !== 'dynamic') return;
      body.pose.linvel = [...linvel];
      body.pose.angvel = [...angvel];
      body.pose.sleeping = false;
    },
    applyImpulse() {}, // A bubble weighs nothing.
    step(dtSec) {
      const dt = dtSec * timeScale;
      if (dt <= 0) return;
      for (const { type, radius, pose } of bodies.values()) {
        if (type !== 'dynamic' || pose.sleeping) continue; // Others move only through `setPose`.
        pose.linvel = [0, -speed, 0];
        pose.angvel = [0, 0, 0];
        pose.pos[1] -= speed * dt;
        if (!floor || pose.pos[1] > radius) continue;
        pose.pos[1] = radius;
        pose.linvel = [0, 0, 0];
        pose.sleeping = true;
      }
    },
    readBody(id, out) {
      const body = bodies.get(id);
      if (body) copyBodyPose(body.pose, out);
      return body !== undefined;
    },
    drainContacts: (): PhysicsContact[] => [],
    dispose: () => bodies.clear(),
  };
  backend.configure(config);
  return backend;
}

registerPhysicsBackend('bubble', async (config) => createBubbleBackend(config));
```

A room then uses it with:

```json
{ "engine": "bubble", "gravity": [0, -9.81, 0], "params": { "speed": 0.5 } }
```

To ship an engine, put it in `web/src/world/physics/`, register it in
[`registry.ts`](../web/src/world/physics/registry.ts), and add it to the tests in
[`physics.test.ts`](../web/src/world/physics/physics.test.ts) that every simulating engine has to pass. Then add it to the
tables above and to the description of `engine` in `web/src/agents/host/mcp/toolsWorld.ts`, which tells agents what there is.
