# A room of 15 000 entities (2027-01-02)

The owner asked for it; the limit was 256. `WORLD_MAX_ENTITIES` in `web/src/world/wire/limits.ts`; the pages also
carry it in `protocol/schema.json`. Times below are from Node and headless Chromium on a cloud machine, not from a headset.

- **What was slow, and is not now** (15 000 grabbable boxes): pointing with one hand 2.4 ms a frame, now 0.2
  (`aimSpheres.ts`); one change while the friend is there 700 ms, now under 1 (`sync/session.ts` looks only at the ids
  that changed: a source's `subscribe` and `readOne` name them); clearing the room 15 s, now 0.1 (`RoomKeeper.goneKeys`);
  the simple engine compared each moving body with every other (`physics/bodyGrid.ts`). A moving instance sends only its
  stretch of the batch to the GPU (`changed` in `worldInstances.ts`). `fullRoom.test.ts` guards these.
- **What is still dear:** bodies that move at the same time (simple engine: 500 falling 13 ms a frame, 2000 50 ms, until
  they come to rest), labels, models, see-through, glowing or textured things (a draw call each), round shapes by the
  thousand (up to 960 triangles each, drawn whether in view or not). `help_read` tells agents. There is no limit on these.
- **Once per join** about a second of work for the comparison of a full room, and about 10 MB each way in all. What the
  browser cannot take at once waits in `net/outbox.ts`, which a live update hands on.
- **The build before** refuses a hello or join of more than 512 entities and reads 4096 entries of a `sync` `state`:
  hence `many` in `world_hello` and `more` in `state`. `check-two-peers.mjs` joins a full room with both builds.
- `world_get` answers with at most 500 entities (`agents/host/worldLook.ts`).
- Not tried: a headset, a real graphics card, a slow line.
