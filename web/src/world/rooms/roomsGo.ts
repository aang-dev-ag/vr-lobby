/**
 * The part of rooms that goes somewhere, and that lists and names rooms (roomsCore.ts has the rest, and why).
 * Fetched when a player first steps into a portal or an agent first asks: a page that never leaves the lobby
 * does not load it. What the friend's page does when this one goes is in roomsCore.ts, which is there from the start of the page.
 */
import { buildThings } from '../prototypes/build.ts';
import { PORTAL_CENTRE_M, portal } from '../prototypes/builders.ts';
import { LOBBY, MAX_ROOMS, cleanRoomName, portalTarget, roomIdOf } from './roomIds.ts';
import { WorldError, ROOM_ID_PATTERN, type EntitySpec, type WorldEntity } from '../types.ts';
import type { Going, Portals, RoomInfo, Via } from './roomTypes.ts';

/** How near the middle of a portal a head is inside it, across the floor and up or down. */
const INSIDE_M = 0.45;
const INSIDE_HEIGHT_M = 1.3;

/** Names are what the portals that lead to a room say. */
function learn({ names }: Going, things: Iterable<Pick<WorldEntity, 'tags' | 'label'>>): void {
  for (const thing of things) {
    const to = portalTarget(thing);
    if (to && to !== LOBBY && thing.label?.text) names.set(to, cleanRoomName(thing.label.text, to));
  }
}

const portalsOf = (rooms: Going): WorldEntity[] => [...rooms.store().entities()].filter((entity) => portalTarget(entity) !== null);

/** Looks for this player's head in a portal, and goes where that one leads. */
export function watchPortals(rooms: Going): Portals {
  /** The entities that are portals, found again when the world changes. */
  let found: WorldEntity[] | null = null;
  /** Those there were when the head was last looked for: one made around a standing player is no step into it. */
  let known = new Set<string>();
  /** A step counts once the head has been outside every portal. */
  let armed = false;

  const all = (): WorldEntity[] => {
    if (!found) {
      found = portalsOf(rooms);
      learn(rooms, found);
    }
    return found;
  };

  return {
    stale: () => void (found = null),
    moved() {
      found = null;
      armed = false;
    },
    step() {
      if (rooms.journey()) return void (armed = false);
      const { x, y, z } = rooms.page.head();
      const inside = all().find(({ pos }) => Math.hypot(x - pos[0], z - pos[2]) < INSIDE_M && Math.abs(y - pos[1]) < INSIDE_HEIGHT_M);
      if (inside && !known.has(inside.id)) armed = false;
      if (known.size !== all().length || all().some(({ id }) => !known.has(id))) known = new Set(all().map(({ id }) => id));
      if (!inside) return void (armed = true);
      if (!armed) return;
      armed = false;
      const via: Via = { pos: [...inside.pos], rot: [...inside.rot], ...(inside.material?.color ? { color: inside.material.color } : {}) };
      try {
        goTo(rooms, portalTarget(inside)!, inside.label?.text, via);
      } catch (err) {
        rooms.page.say(`The portal stays shut: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

/** A portal to `to` in the room the world shows, where there is none: at `via`, or behind the player. */
function wayBack(rooms: Going, to: string, via?: Via): void {
  const store = rooms.store();
  if ([...store.entities()].some((entity) => portalTarget(entity) === to)) return;
  // Nobody stepped through anything: a room that has portals is left as it is.
  if (!via && portalsOf(rooms).length > 0) return;
  const { x, z } = rooms.page.head();
  const at: [number, number, number] = via ? [via.pos[0]!, via.pos[1]! - PORTAL_CENTRE_M, via.pos[2]!] : [x, 0, z + 1.5];
  const specs = portal(at, rooms.nameOf(to), via?.color);
  if (!specs) return;
  const turned = via ? specs.map((spec): EntitySpec => ({ ...spec, rot: [via.rot[0]!, via.rot[1]!, via.rot[2]!, via.rot[3]!] })) : specs;
  try {
    buildThings(store, [{ name: `portal-${to}`, specs: turned }]);
  } catch (err) {
    console.warn(`[rooms] No portal back to "${to}" could be put here:`, err);
  }
}

/** Why this page cannot go anywhere now, or null. */
function blocked(rooms: Going): string | null {
  if (!rooms.keeper) return 'this browser keeps nothing, so there is only the lobby';
  if (rooms.journey()) return 'the other player is just taking you both to another room';
  if (rooms.page.connected() && !rooms.peerKnows()) return 'the other player\'s page is from before there were rooms: it has to be reloaded once';
  return null;
}

/** Takes both players to `room`. Throws a `WorldError` that says why not. */
export function goTo(rooms: Going, room: string, name?: string, via?: Via): RoomInfo {
  const { page, keeper, names } = rooms;
  const why = blocked(rooms);
  if (why || !keeper) throw new WorldError('unavailable', why ?? 'no rooms here');
  if (!ROOM_ID_PATTERN.test(room)) throw new WorldError('invalid', `"${room}" is no room's id`);
  const from = rooms.current();
  const kept = keeper.rooms();
  if (room !== LOBBY && !kept.has(room) && kept.size >= MAX_ROOMS) throw new WorldError('limit', `there are ${kept.size} rooms already; at most ${MAX_ROOMS} are kept`);
  if (name !== undefined && room !== LOBBY) names.set(room, cleanRoomName(name, room));
  if (room !== from) {
    const told = page.connected();
    const label = room === LOBBY ? {} : { name: rooms.nameOf(room) };
    learn(rooms, rooms.store().entities());
    page.release();
    page.rules.leave(from);
    if (told) page.send({ type: 'world_room', room, ...label, go: 'leave' });
    page.quietly(() => keeper.moveTo(room));
    wayBack(rooms, from, via);
    // A friend whose page is not there yet, or not yet greeted, hears at least where this page is now.
    page.send({ type: 'world_room', room, ...label, ...(told ? { go: 'arrive' as const } : {}) });
    page.rules.arrive(room);
    (rooms.portals ??= watchPortals(rooms)).moved();
    page.say(`You are in ${rooms.nameOf(room)}`);
  }
  return { id: room, name: rooms.nameOf(room), things: rooms.store().size, here: true };
}

/** Every room this browser keeps something of, or that a portal leads to. */
export function listRooms(rooms: Going): RoomInfo[] {
  const here = rooms.current();
  const kept = rooms.keeper?.rooms() ?? new Map<string, EntitySpec[]>();
  if (!kept.has(LOBBY)) kept.set(LOBBY, []);
  const live = [...rooms.store().entities()];
  for (const things of [...kept.values(), live]) learn(rooms, things);
  // Rooms that only a portal knows of: nobody has been there yet.
  for (const things of [...kept.values(), live]) {
    for (const thing of things) {
      const to = portalTarget(thing);
      if (to && !kept.has(to)) kept.set(to, []);
    }
  }
  return [...kept].map(([id, things]) => ({ id, name: rooms.nameOf(id), things: id === here ? live.length : things.length, here: id === here }));
}

/** The room an agent means by a name or an id; a name that is not there yet is a new room's. */
export function resolveRoom(rooms: Going, asked: unknown): { room: string; name?: string } {
  if (typeof asked !== 'string' || asked.trim() === '') throw new WorldError('invalid', 'room: the name of a room, or "Lobby"');
  const wanted = asked.trim();
  if (/^lobby$/i.test(wanted)) return { room: LOBBY };
  const known = listRooms(rooms).find(({ id, name }) => id === wanted || name.toLowerCase() === wanted.toLowerCase());
  if (known) return { room: known.id };
  const room = roomIdOf(wanted);
  if (room === null) throw new WorldError('invalid', `room: "${wanted}" has no letter or digit to make a room of`);
  return { room, name: wanted };
}
