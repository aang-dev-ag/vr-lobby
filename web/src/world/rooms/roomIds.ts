/**
 * Rooms: the lobby and the others that portals lead to (docs/ROOMS.md). The live world holds one room at a
 * time, for both players; the others are kept in this browser until somebody goes there. This file is what
 * the parts that keep, compare and show rooms agree on: how a room is named, under which key a thing of a
 * room is kept, and how a portal says where it leads. No storage, world or DOM here.
 */
import type { WorldEntity } from '../types.ts';

/** The room the page starts in, and the one every older build knows as "the room". */
export const LOBBY = 'lobby';
export const LOBBY_NAME = 'Lobby';
export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const ROOM_NAME_MAX_CHARS = 80;
/** As many rooms are listed and made; a limit against a full storage, not against anybody. */
export const MAX_ROOMS = 32;

/** Every entity of a portal has it. */
export const PORTAL_TAG = 'portal';
/** `to-<room>`: where the portal leads. */
export const PORTAL_TO_PREFIX = 'to-';

/** The id of the room a name stands for: "Mini Golf" is `mini-golf`. Null for a name that has nothing to make one of. */
export function roomIdOf(name: string): string | null {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 40)
    .replace(/[^a-z0-9]+$/, '');
  return ROOM_ID_PATTERN.test(id) ? id : null;
}

/** What a room is called where nobody gave it a name: `mini-golf` is "Mini golf". */
export function roomNameOf(id: string): string {
  if (id === LOBBY) return LOBBY_NAME;
  const words = id.replace(/[-_]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : id;
}

export const cleanRoomName = (name: unknown, id: string): string =>
  (typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, ROOM_NAME_MAX_CHARS) : '') || roomNameOf(id);

const KEPT_PREFIX = '@';

/**
 * The key a thing of `room` is kept under. The lobby's things have their plain ids, as before there were
 * rooms; another room's are `@<room>/<id>`, which no entity id can be, so a build from before takes them
 * for nothing of its own and leaves them alone.
 */
export const keptKey = (room: string, id: string): string => (room === LOBBY ? id : `${KEPT_PREFIX}${room}/${id}`);

/** The room and the id of a kept key. */
export function readKeptKey(key: string): { room: string; id: string } {
  if (!key.startsWith(KEPT_PREFIX)) return { room: LOBBY, id: key };
  const cut = key.indexOf('/');
  const room = key.slice(1, cut);
  return cut > 1 && ROOM_ID_PATTERN.test(room) && room !== LOBBY ? { room, id: key.slice(cut + 1) } : { room: LOBBY, id: key };
}

/** The room a portal's entity leads to, or null for what is no portal. */
export function portalTarget({ tags }: Pick<WorldEntity, 'tags'>): string | null {
  if (!tags?.includes(PORTAL_TAG)) return null;
  const to = tags.find((t) => t.startsWith(PORTAL_TO_PREFIX))?.slice(PORTAL_TO_PREFIX.length);
  return to && ROOM_ID_PATTERN.test(to) ? to : null;
}
