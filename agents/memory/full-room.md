# A room of 15 000 entities (2027-01-02)

The owner asked for it; the limit was 256. `WORLD_MAX_ENTITIES` in `web/src/world/wire/limits.ts`; the pages also
carry it in `protocol/schema.json`. Times below are from Node and headless Chromium on a cloud machine, not from a headset.

- **What was slow, and is not now** (15 000 grabbable boxes): pointing with one hand 2.4 ms a frame, now 0.2
  (`aimSpheres.ts`); one change while the friend is there 700 ms, now under 1 (`sync/session.ts` looks only at the ids
  that changed: a source's `subscribe` and `readOne` name them); clearing the room 15 s, now 0.1 (`RoomKeeper.goneKeys`);
  the simple engine compared each moving body with every other (`physics/bodyGrid.ts`). A moving instance sends only its
  stretch of the batch to the GPU (`changed` in `worldInstances.ts`). `fullRoom.test.ts` guards these.
- **What is still dear:** bodies that move at the same time (`box3d`: 500 falling into a pile about 0.9 ms a frame, 2000 about 5 ms;
  `simple` 42 and 338; until they come to rest), labels, models, see-through, glowing or textured things (a draw call each), round shapes by the
  thousand (up to 960 triangles each, drawn whether in view or not). `help_read` tells agents. There is no limit on these.
- **Once per join** about a second of work for the comparison of a full room, and about 10 MB each way in all. What the
  browser cannot take at once waits in `net/outbox.ts`, which a live update hands on.
- **The build before** refuses a hello or join of more than 512 entities and reads 4096 entries of a `sync` `state`:
  hence `many` in `world_hello` and `more` in `state`. `check-two-peers.mjs` joins a full room with both builds.
- `world_get` answers with at most 500 entities (`agents/host/worldLook.ts`).
- Not tried: a headset, a real graphics card, a slow line.
- **Collision finding, once per engine step, is most of `box3d`'s work in a pile,** not the solver's sub-steps. At 72 Hz
  the 1/90 s limit made two steps a frame; above 100 awake bodies it is now one. Longer steps let fast throws pass through
  held and loose things (they did before too, from 15 m/s), so a throw is marked as a bullet. Numbers and what
  did not help (sub-steps, threads): [docs/WORLD-PHYSICS.md](../../docs/WORLD-PHYSICS.md#box3d-the-usual-engine).
- **Each call into WebAssembly counts at this size.** Every step of `box3d` writes what the awake bodies do to memory, where
  `box3dBackend.ts` reads it; a body that no step wrote sleeps where it was. Touches are kept per body, since taking out a
  body used to look through all pairs of the room.
- **Other engines and physics on the graphics card** were measured or looked into and not taken:
  [docs/WORLD-PHYSICS.md](../../docs/WORLD-PHYSICS.md#box3d-the-usual-engine).
- **The pyramid of 10 000 blocks** (`games/block-pyramid`, asked for by the owner) showed what else grows with what moves: the whole pile woke at one hit
  (`settling` in `shim.c`), each place was written to the database in a transaction of its own (`store.ts` now writes what comes in one go together, `savedRoom.ts` 25 things a
  frame), each touch was a checked event (50 a frame now), and scripts were sent every pose (500 a batch now). To look for more: load the game with
  `__vrLobbyDiag().roomCheck.games.agentRules.load`, emit `bp-fire`, and take a CPU profile.
- **Heavy `box3d` rooms run in a worker, and frames never wait for them** (`box3dWatched.ts`, `box3dDetached.ts`, asked for by the owner, who wants
  "tons of entities"). A change made while a step is under way is not in its answer, so `Unsent` corrects the answer. A nudge by the
  friend's packets is sent as a move by so much, since an absolute pose would throw the body back by the time of a step. What is left per moving
  body on the page is its pose: the store, the view (three.js also works out Euler angles each time a quaternion is set) and the packets.
