# Rooms and portals

**Status, 2026-12-31: built in `web/`**, tried with unit tests (two stores, keepers and comparisons wired together,
`rooms.test.ts`) and with two pages in headless Chromium (`web/scripts/check-rooms.mjs`: going, building on both
sides, reloads of either page, coming back, a running script). Not yet tried on a headset or between two computers. The owner asked for it on 2026-12-31:
"we can go through a portal and be transported to another world with assets that are separate … hop from room to
room, building out different things like different games or environments".

## What the players get

- **The lobby** is the room there always was. Other rooms are made by going to them.
- **A portal** is a glowing ring with the name of the room it leads to. A player who walks their head into it
  takes **both** players there: the room they were in goes, as it stands, and the other one appears around them.
  Where the portal stood, the new room has one that leads back.
- **Each room has its own** objects and where they stand, physics, and running games and scripts. Games of the
  room that is left stop; those of the room that is entered are on again, as after a reload.
- **Windows, panels and screens stay in the room they were opened in** (the owner's decision, 2027-01-02): while the
  players are elsewhere they are not drawn, cannot be pressed and are not shared with the friend, and they are back
  where they stood when the players return. That holds for conversations, windows of agents and games, pinned panels,
  an agent's own panel and shared screens. A screen that is shared goes on being captured; "Bring here" moves it to
  the room the players are in. Opening a window of settings again brings it too.
- **The game table and the boards (What's new) are the lobby's** and stay there.
- **Agents stay in their room too** (the owner's decision, 2027-01-02): the one they first appeared in, or were called
  to last. Their puppets, and those of games, are not in the room the players go to and stand where they stood when
  they return. An agent that stayed behind is not heard and can do nothing in the players' room. Talking to it calls
  it over, and so does its switch on the Personas page of the wrist menu, which says "In another room". Only an agent
  that takes the players somewhere itself (`room_go`) comes along, since it is asked to do something there.
- **What comes along:** the players, the backdrop, and what belongs to the player and not
  to a place: the wrist menu, captions, notices, and a question that waits for their answer (an approval).
- A portal is an ordinary thing of the room: moved and turned by its gizmo, removed like anything else. An agent
  builds one with `world_build` (`Portal([x, y, z], "Arcade")`), lists rooms with `room_list` and takes the
  players somewhere with `room_go`.
- At most 32 rooms, each with up to 256 entities as the lobby always had: limits against a full storage.

## How it works

The world protocol and the live world know nothing of rooms: the world is one set of entities for both sides.
A room that nobody is in exists only as what the two browsers keep of it.

| Part | Where |
|---|---|
| Names, ids, kept keys, what makes an entity a portal | [`rooms/roomIds.ts`](../web/src/world/rooms/roomIds.ts) |
| What the page holds: fetches the next part as the page starts, and passes everything on to it | [`rooms/rooms.ts`](../web/src/world/rooms/rooms.ts) |
| Following the friend, meeting, saying which room; fetched as the page starts | [`rooms/roomsCore.ts`](../web/src/world/rooms/roomsCore.ts) |
| Going, the step into a portal, listing; fetched when there is a portal or somebody goes | [`rooms/roomsGo.ts`](../web/src/world/rooms/roomsGo.ts) |
| Keeping each room's things and physics, putting a room into the world | `RoomKeeper` in [`savedRoom.ts`](../web/src/world/savedRoom.ts) |
| Comparing all rooms with the friend's copy | `roomSource` in [`sync/sources.ts`](../web/src/sync/sources.ts) |
| Keeping each room's rule sets | [`rules/keptRules.ts`](../web/src/world/rules/keptRules.ts), [`rules/leaveRules.ts`](../web/src/world/rules/leaveRules.ts) |
| The portal as an object | `portal` in [`prototypes/builders.ts`](../web/src/world/prototypes/builders.ts) |
| Which room the page is in, for what is not a world entity | [`shared/roomNow.ts`](../web/src/shared/roomNow.ts) |
| Windows of a room | `Windows` in [`ui/windows.ts`](../web/src/ui/windows.ts) (`has` and `here` are about this room, `holds` about all) |
| Screens of a room | [`screen/localScreens.ts`](../web/src/screen/localScreens.ts), [`screen/forwardedScreens.ts`](../web/src/screen/forwardedScreens.ts) |
| The room of each agent | [`agents/body/bodyRooms.ts`](../web/src/agents/body/bodyRooms.ts), used by `AgentBodies`; other puppets in [`puppets/roomPuppets.ts`](../web/src/world/puppets/roomPuppets.ts) |
| On the wire | `world_room`, [protocol/world.md §8, Rooms](../protocol/world.md#rooms) |

**Going** (`goTo` in `roomsGo.ts`), on the page of the player who stepped through: let go of what is held; keep and stop
the room's rule sets; tell the friend `world_room` `leave`; write down where things stand, clear the world and spawn
what is kept of the other room (`RoomKeeper.moveTo`), with its physics or the usual ones; put a portal back where
there is none; tell the friend `arrive`; start the rule sets kept for that room.

**Following**, on the friend's page: at `leave` it stops its own rule sets and counts the room as left, and until
`arrive` it writes nothing down of what it hears. The clear of a journey must never be kept as a removal: that
would delete the room that was left from the friend's copy, and the comparison would hand the deletion back.

**Keeping.** The lobby's records are where they always were. Another room's have keys an entity id cannot be
(`@arcade/ball`), so that one collection and one comparison hold all rooms, and a build from before refuses them
instead of putting them into its room. Every room is compared on meeting (docs/STORAGE.md §5); only records of the
room the two are in are put into the live world.

**Meeting.** Each page says its room before the world's hello. The side whose world is replaced by the join is
then in the other side's room. Its own room stays kept, and is handed to the friend by the comparison.

**A friend's page from before** never says `world_room`. While it is connected nobody goes anywhere (the portal says
why), and a page that is in another room goes back to the lobby before it answers that page's hello. Without this
such a page would keep the journey as "everything removed, other things built", in its one room, and hand that to
the lobby's records of the new page.

## Decided, and why

- **Both players go together.** Two live worlds, one per player, would need the world protocol, ownership,
  physics and the comparison to be about a room each; avatars, voices and puppets would need a room too. One live
  world keeps all of that as it is. If the players want to be in different rooms at once, that is the next step.
- **No new protocol version.** The journey is made of messages every version knows; `world_room` only says what
  they mean, and a side that does not know it is never sent a journey.
- **A room is made by going.** There is no list of rooms to keep in step: a room is what is kept under its key,
  and its name is what the portals that lead to it say.

## Not done

- A way for a player to make a portal without an agent, other than to a plugin's room ([PLUGINS.md](PLUGINS.md)).
- Renaming or deleting a room; a room is emptied with `world_remove` (`all: true`) in it.
- A backdrop per room, other than a plugin's own surroundings.
- Players in different rooms at the same time.
- Personas in different rooms can still start a conversation; only the one in the players' room is heard.
- Puppets that are nobody's body are kept for their room only until the page is reloaded, as before.
- A fade while the room changes.
