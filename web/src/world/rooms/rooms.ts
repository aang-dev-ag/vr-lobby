/**
 * Rooms, as the page holds them (docs/ROOMS.md): the little that must be in the page's first file. The part
 * that does the work is roomsCore.ts, fetched as the page starts and long there before a friend's page can be
 * joined. Until it is, nothing about rooms happens; should the friend's page say something of another room
 * all the same, nothing more is kept, so that a room this page cannot follow to is not taken for its own.
 */
import type { RoomInfo, RoomsPage } from './roomTypes.ts';
import type { RoomsCore, leaveRules } from './roomsCore.ts';

type Games = Parameters<typeof leaveRules>;
/** What the page hands in: as the core wants it, but with the games of now in place of how to leave them. */
export type RoomsHost = Omit<RoomsPage, 'rules' | 'keeper' | 'release'> & {
  /** What keeps the rooms (sync/keeping.ts); this part joins it, and hears of the world channel and of each frame from it. */
  keeping: { keeper: RoomsPage['keeper']; join(part: { peerOpened(): void; update(nowMs: number): void }): void };
  /** Whatever holds things in the players' hands, as it is now. */
  hands(): Array<{ releaseAll(): void }>;
  rules: { games(): [Games[0], Games[1]]; arrive(room: string): void };
};

export function createRooms(page: RoomsHost) {
  const { keeper } = page.keeping;
  let core: RoomsCore | null = null;
  const ready = (): Promise<RoomsCore> => import('./roomsCore.ts').then(
      ({ createRoomsCore, leaveRules }) => (core ??= createRoomsCore({ ...page, keeper, release: () => page.hands().forEach((hand) => hand.releaseAll()), rules: { leave: (room) => leaveRules(...page.rules.games(), room), arrive: (room) => page.rules.arrive(room) } })),
    );
  // Failing to fetch it shows where somebody asks for a room; here there is nobody to tell.
  ready().catch(() => undefined);

  const rooms = {
    /** The room the world shows. */
    current: (): string => keeper?.room ?? 'lobby',
    peerOpened: (): void => core?.peerOpened(),
    peerClosed: (): void => core?.peerClosed(),
    /** True when the message was about rooms and is dealt with. Call it before the world takes the message. */
    handleMessage(message: unknown): boolean {
      if (core) return core.handleMessage(message);
      const said = message as { type?: unknown; room?: unknown; go?: unknown } | null;
      if (said?.type !== 'world_room') return false;
      if (keeper && (said.go !== undefined || said.room !== keeper.room)) keeper.away = true;
      return true;
    },
    update: (nowMs: number): void => core?.update(nowMs),
    /** What an agent can do about rooms (minimalBridge/mcp/toolsWorld.ts): list them, and take both players to one. */
    ops: {
      room_list: (): Promise<{ current: string; rooms: RoomInfo[] }> => ready().then((c) => c.ops.room_list()),
      room_go: (args: { room?: unknown }): Promise<{ room: RoomInfo }> => ready().then((c) => c.ops.room_go(args)),
    },
  };
  page.keeping.join(rooms);
  return rooms;
}

export type Rooms = ReturnType<typeof createRooms>;
