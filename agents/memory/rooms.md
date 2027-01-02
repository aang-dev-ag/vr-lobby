# Rooms and portals (2026-12-31)

Design and what is decided: [docs/ROOMS.md](../../docs/ROOMS.md). This note holds the traps. Read from the code
and seen in unit tests unless it says otherwise.

- **The live world is one room for both players.** A journey is `world_reset` plus spawns, wrapped in `world_room`
  `leave` and `arrive`. Anything that listens to the world and writes things down must not take the reset of a
  journey for a removal: `RoomKeeper` is `held` on the page that goes and `away` on the page that follows. A new
  listener that keeps state per entity needs the same care.
- **`RoomKeeper` ids are room-local, its records are not.** Inside the keeper an id is an entity's; in the kept
  collection, the ledger, `skip` and the conflict list it is the kept key (`@room/id`, plain for the lobby). Use
  `keptKey` and `readKeptKey`, never string work of your own.
- **`room.watch` (place/room.ts) gives placements again to what this page spawns.** What a journey puts back goes
  through `room.quietly`, or every visit would turn the furniture once more (the fault of 2026-12-31 that
  `filling` fixed for reloads).
- **The rule host is disposed between `leave` and `arrive`.** On the following page that lasts until the friend's
  `arrive`, some frames. `main.ts` keeps calling `rulesHost.update` and `handleMessage` on it meanwhile.
- **`leaveRules` stops the sets before it disposes of the host**, which closes their windows and ends the
  friend's copies; it keeps the snapshot taken before the stopping, and writes it last, since each stop also
  writes the (stopped) sets down through the host's `onChange`.
- **`world_hello` requires `v === WORLD_VERSION` exactly** (`messages.ts`), so the world protocol cannot be given
  a new number without cutting off the build before. That is why rooms ride on a message an old page drops, and
  why a page never goes anywhere while the friend has not said `world_room`.
- **Positions travel as int16 millimetres** (`stateCodec.ts`, avatar packets), about ±32 m. Rooms side by side in
  one world, far apart, were ruled out by that and by the 256 entities a world holds.
- **The page's entry chunk was about 0.8 KiB under its 200 KiB budget before this** (`check-bundle`), and rooms
  first went over it, then again when another change landed beside it. So `rooms.ts`, the only part in the
  entry chunk, does nothing but fetch `roomsCore.ts` as the page starts and pass calls on; `leaveRules.ts` comes
  with the core for the same reason. Before the core is there nothing about rooms happens, which is long before
  a friend's page can be joined; should a `world_room` of another room come all the same (or the core fail to
  load), `rooms.ts` sets `keeper.away`, so that a room this page cannot follow to is not saved as its own.
  `roomsGo.ts` is fetched later still, when there is a portal or somebody goes. Rooms cost the entry chunk about 0.2 KiB this way.
- `web/scripts/check-rooms.mjs` is the two-page check in a browser; run it after `pnpm build` when touching any
  of this. Like `check-room-cycles.mjs` it needs Playwright (`PLAYWRIGHT`, `CHROME`) and is not part of `pnpm test`.
- `main.ts` is at its 3279 lines with this. That is why `rooms.ts` joins `keeping` (`keeping.join`), which tells
  it when the world channel is up and of each frame, in place of two more calls in `main.ts`. New page glue
  belongs in `world/rooms/`.
- **Windows, panels and screens belong to a room (2027-01-02).** `shared/roomNow.ts` says which one the page is in; it
  changes in `ruleSets.ts` `arrive`, before the games of the room start, so that what they show opens in the right
  one. `Windows.has` is "open in this room", `holds` is "open anywhere": a guard such as "load once" or "already
  open" that uses `has` opens a second one in the next room. What keeps state by window or screen id must add the
  room. Approval frames are the exception and follow the player.
- **Agents belong to a room as well (2027-01-02, `agents/body/bodyRooms.ts`).** An agent without a body is not the
  same as one that is elsewhere: `bodyOfCaller` lends one without a body that of the conversation in front, so
  `roomPuppets.bodyOf` asks `isElsewhere` first. Bodies are made and removed by `AgentBodies.sync`, a frame after the
  change of room; what depends on who came along (`roomChanged` of the voices) waits for that.
- The friend needs no word of it: what is not in the room is simply not shared, so a page from before works too.
- Not tried: a headset, two computers, a rule set that is shared while the players go, a journey during a live update.
