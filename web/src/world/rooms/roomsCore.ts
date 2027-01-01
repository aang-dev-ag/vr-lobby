/**
 * Going from room to room (docs/ROOMS.md). The live world is one room for both players; a portal, an agent or
 * the friend's page puts another in its place. What each room holds is kept by `RoomKeeper` (savedRoom.ts),
 * and compared with the friend's copy like the lobby always was (sync/sources.ts); this part decides when to
 * go, tells the friend's page what the clear and the spawns of a journey mean, and carries the games along:
 * those of the room that is left stop, those of the room that is entered start as after a reload.
 *
 * No DOM and no three.js here: the page hands in what it needs. The page itself holds only rooms.ts, which
 * fetches this file as the page starts: the first file of the page has a size it must stay under.
 */
import { parseWorldMessage } from '../messages.ts';
import type { WorldChange, WorldRoomMessage, WorldStore } from '../types.ts';
import { LOBBY, cleanRoomName, portalTarget, roomNameOf } from './roomIds.ts';
import type { Going, RoomInfo, RoomsPage, Via } from './roomTypes.ts';

/** The room is said again this often, so that a page that was renewed hears it (protocol/world.md §8). */
const SAY_AGAIN_MS = 10_000;
/** A friend's journey that never says it arrived is over after this long. */
const JOURNEY_MAX_MS = 15_000;

export function createRoomsCore(page: RoomsPage) {
  const { keeper } = page;
  /** The friend's page knows of rooms: it said which one it is in. */
  let peerKnows = false;
  /** The room the friend's page last said it is in. */
  let peerRoom: string | null = null;
  /** The friend is taking both players somewhere, since then; the world is neither room meanwhile. */
  let journeyAt: number | null = null;
  let saidAt = -Infinity;
  let watched: WorldStore | null = null;
  let unwatch: (() => void) | null = null;

  const current = (): string => keeper?.room ?? LOBBY;
  const code = (): Promise<typeof import('./roomsGo.ts')> => import('./roomsGo.ts');

  /** What the part that goes is handed (roomsGo.ts); it is fetched when there is a portal, or somebody goes or asks. */
  const going: Going = {
    page,
    keeper,
    /** What the players call the rooms, as far as this page has heard. */
    names: new Map(),
    current,
    nameOf: (room) => going.names.get(room) ?? roomNameOf(room),
    peerKnows: () => peerKnows,
    journey: () => journeyAt !== null,
    store: () => watch(),
    portals: null,
  };
  const named = ({ room, name }: WorldRoomMessage): void => {
    if (name !== undefined && room !== LOBBY) going.names.set(room, cleanRoomName(name, room));
  };

  /** There is a portal in the world: from now on a step into one is looked for. */
  const withPortals = (): void => {
    if (going.portals) return;
    void code().then(({ watchPortals }) => (going.portals ??= watchPortals(going)));
  };

  const announce = (): void => {
    saidAt = performance.now();
    page.send({ type: 'world_room', room: current(), ...(current() === LOBBY ? {} : { name: going.nameOf(current()) }) });
  };

  /** The world's join took the friend's room in place of this one: this page is in that room now. */
  const adopt = (room: string): void => {
    if (!keeper || room === current()) return;
    page.rules.leave(current());
    keeper.enter(room);
    // After the things of that room, which come with the join in this very turn.
    queueMicrotask(() => page.rules.arrive(room));
  };

  const onChange = (change: WorldChange): void => {
    if (change.kind === 'event' || change.kind === 'owner' || change.kind === 'physics') return;
    going.portals?.stale();
    if (change.kind === 'spawn' && portalTarget(change.entity) !== null) withPortals();
    if (change.kind === 'reset' && change.join && journeyAt === null) adopt(peerRoom ?? LOBBY);
  };

  const watch = (): WorldStore => {
    const store = page.store();
    if (store !== watched) {
      unwatch?.();
      watched = store;
      going.portals?.stale();
      unwatch = store.subscribe(onChange);
      for (const entity of store.entities()) if (portalTarget(entity) !== null) withPortals();
    }
    return store;
  };

  /** The friend's page said where it is, or where it takes both players. */
  const hear = (message: WorldRoomMessage): void => {
    peerKnows = true;
    named(message);
    peerRoom = message.room;
    if (message.go === undefined || !keeper) return;
    if (message.go === 'arrive') return land(true);
    if (journeyAt !== null) return;
    watch();
    page.release();
    page.rules.leave(current());
    keeper.enter(message.room);
    keeper.away = true;
    journeyAt = performance.now();
  };

  /** The friend's journey is over, or the friend is gone in the middle of it. */
  const land = (say: boolean): void => {
    if (journeyAt === null || !keeper) return;
    journeyAt = null;
    keeper.away = false;
    going.portals?.moved();
    page.rules.arrive(current());
    if (say) page.say(`You are in ${going.nameOf(current())}`);
  };

  watch();

  return {
    /** The room the world shows. */
    current,
    /** Every room this browser keeps something of, or that a portal leads to. */
    list: (): Promise<RoomInfo[]> => code().then(({ listRooms }) => listRooms(going)),
    /** Takes both players to `room`. Rejects with a `WorldError` that says why not. */
    go: (room: string, name?: string, via?: Via): Promise<RoomInfo> => code().then(({ goTo }) => goTo(going, room, name, via)),
    /** The world channel is up: says which room this page is in, before the world's own hello. */
    peerOpened(): void {
      watch();
      peerKnows = false;
      peerRoom = null;
      announce();
    },
    peerClosed(): void {
      peerKnows = false;
      peerRoom = null;
      land(false);
    },
    /** True when the message was about rooms and is dealt with. Call it before the world takes the message. */
    handleMessage(message: unknown): boolean {
      const type = (message as { type?: unknown } | null)?.type;
      if (type === 'world_hello' && !peerKnows && keeper && current() !== LOBBY && journeyAt === null) {
        // A page from before there were rooms would keep this room as its lobby: it is met in the lobby.
        watch();
        page.release();
        page.rules.leave(current());
        page.quietly(() => keeper.moveTo(LOBBY));
        page.rules.arrive(LOBBY);
        page.say('Back in the lobby: the other player\'s page knows no other room yet');
      }
      if (type !== 'world_room') return false;
      try {
        hear(parseWorldMessage(message) as WorldRoomMessage);
      } catch (err) {
        console.warn('[rooms] Dropped a message from the peer:', err);
      }
      return true;
    },
    /** Once a frame: a step into a portal, and the room said again. */
    update(nowMs: number): void {
      watch();
      if (journeyAt !== null && nowMs - journeyAt > JOURNEY_MAX_MS) land(false);
      if (page.connected() && nowMs - saidAt >= SAY_AGAIN_MS) announce();
      going.portals?.step();
    },
    /** What an agent can do about rooms (minimalBridge/mcp/toolsWorld.ts). */
    ops: {
      room_list: async (): Promise<{ current: string; rooms: RoomInfo[] }> => ({ current: current(), rooms: (await code()).listRooms(going) }),
      room_go: async (args: { room?: unknown }): Promise<{ room: RoomInfo }> => {
        const { goTo, resolveRoom } = await code();
        const { room, name } = resolveRoom(going, args.room);
        return { room: goTo(going, room, name) };
      },
    },
    dispose(): void {
      unwatch?.();
      unwatch = null;
      watched = null;
    },
  };
}

export type RoomsCore = ReturnType<typeof createRoomsCore>;

export { leaveRules } from '../rules/leaveRules.ts';
