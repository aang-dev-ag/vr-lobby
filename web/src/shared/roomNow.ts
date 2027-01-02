/**
 * The room the players are in, for what stands in rooms without being one of the world's things: windows, panels,
 * screens. Each belongs to the room it was opened in and is seen there only (docs/ROOMS.md). Set once the things of
 * the room are there (world/rules/ruleSets.ts), so that a window can stand on one of them again.
 */
type Entered = (room: string, left: string) => void;

/** The room every player starts in (`LOBBY` in world/rooms/roomIds.ts). */
const FIRST = 'lobby';
let now = FIRST;
const listeners = new Set<Entered>();

export const roomNow = (): string => now;

export function enterRoom(room: string): void {
  const left = now;
  if (room === left) return;
  now = room;
  for (const entered of listeners) entered(room, left);
}

/** `entered` hears of each change of room. Gives the way to stop it. */
export function onRoom(entered: Entered): () => void {
  listeners.add(entered);
  return () => void listeners.delete(entered);
}
