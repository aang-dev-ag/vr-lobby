/**
 * What the two parts of rooms share (roomsCore.ts, which is fetched as the page starts, and roomsGo.ts, which is fetched when
 * somebody first goes): what the page hands in, and the state that going and listing read and change.
 */
import type { RoomKeeper } from '../savedRoom.ts';
import type { WorldRoomMessage, WorldStore } from '../types.ts';

export interface Point {
  x: number;
  y: number;
  z: number;
}

export interface RoomsPage {
  /** What keeps the rooms; null where the browser gives no database, and there is only the lobby. */
  keeper: RoomKeeper | null;
  /** The world of the moment: a rejoin or a live update makes another. */
  store: () => WorldStore;
  send: (message: WorldRoomMessage) => void;
  /** The friend's page is there on the world channel. */
  connected: () => boolean;
  /** Where this player's head is, in the room's frame. */
  head: () => Point;
  /** Lets go of what this player holds or moves, before it goes. */
  release: () => void;
  /** The games and scripts of this page: `leave` keeps and stops those of the room, `arrive` starts those kept for it. */
  rules: { leave(room: string): void; arrive(room: string): void };
  /** Puts kept things into the world without the page taking them for newly made (place/room.ts). */
  quietly: (fill: () => void) => void;
  /** A line for the player. */
  say: (text: string) => void;
}

export interface RoomInfo {
  id: string;
  name: string;
  /** How many things stand in it. */
  things: number;
  /** The players are in it now. */
  here: boolean;
}

/** The portals of the room the world shows, and the step into one (`watchPortals` in roomsGo.ts). */
export interface Portals {
  /** Once a frame. */
  step(): void;
  /** The world changed: which entities are portals is found again. */
  stale(): void;
  /** The world is another room's now: a step counts again once the head has left every portal. */
  moved(): void;
}

/** What `roomsGo.ts` is handed: the state of `createRooms` that going and listing read and change. */
export interface Going {
  page: RoomsPage;
  keeper: RoomKeeper | null;
  names: Map<string, string>;
  current: () => string;
  nameOf: (room: string) => string;
  /** The friend's page said which room it is in: it knows of rooms. */
  peerKnows: () => boolean;
  /** The friend is taking both players somewhere right now. */
  journey: () => boolean;
  /** The world of the moment, watched. */
  store: () => WorldStore;
  /** Null until there is a portal in the world, or somebody went. */
  portals: Portals | null;
}

/** Where a portal stood that a player stepped through: the way back is put there. */
export interface Via {
  pos: readonly number[];
  rot: readonly number[];
  color?: string;
}
