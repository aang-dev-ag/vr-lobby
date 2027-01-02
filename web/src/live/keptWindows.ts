/**
 * The windows that stand in the room and where the player put them, kept in this browser so that a reload of the
 * page and a live update give them back as they were left: open, in their place, as large as they were pulled.
 *
 * Two kinds are kept here, each under a name that stays the same across a reload: the conversations' windows
 * (agents/chat/chatWindow.ts, by the agent's `home` and the seat, as the bodies' places are in agents/body/bodyPlaces.ts) and
 * the windows agents and games put up with `window_show` (world/roomUiImpl.ts, by their id). One of another room than the
 * lobby has that room in front of its name (`keptKey` in world/rooms/roomIds.ts). The agent's panel
 * has its place with the rest of what the tab shows (reloadKept.ts).
 *
 * Fetched with what draws the windows (agents/chat/chatWindowImpl.ts, world/roomUiImpl.ts): the page has only the door
 * to what the browser keeps from the start (keptStore.ts), as its first download has no room for more.
 */
import type { Vec3Tuple } from '../protocol/packets.ts';
import type { KeptStore } from './keptStore.ts';
import { isObject } from '../shared/json.ts';

/** Where a window stands: its middle, and its turn about the vertical. In the frame of the room's scene. */
export interface WindowPose {
  pos: Vec3Tuple;
  yaw: number;
}

/** A conversation's window. */
export interface KeptChatWindow extends WindowPose {
  /** It was open when last seen; one the player closed stays closed, and keeps the rest for when it opens again. */
  open: boolean;
  /** Its width in letters' heights and its rows of text (`ChatWindow.size`). */
  size?: [number, number];
  /** Filter state (`v: 2` marks the new default with thoughts and logs on). */
  show?: { v?: number; chat?: boolean; thoughts: boolean; log: boolean };
  /** The player put it where it stands; without this it hangs over its agent's head, where that has a body. */
  moved?: boolean;
  /** The player keeps it to themselves. */
  private?: boolean;
  /** Whether the friend scrolls this window together with its owner (off by default). */
  sharedScroll?: boolean;
}

/**
 * A window put up with `window_show`: while it is open, all of it; once it is closed, only where the player had put
 * it, for when its game or agent shows it again.
 */
export interface KeptRoomWindow {
  /** Its program as it is now, patches included; empty once it is closed. */
  code: string;
  /** It is not open: it is not opened again by the page, and only its place is remembered. */
  closed?: boolean;
  /** The agent it is of. */
  by?: string;
  /** The thing it stands on. */
  on?: string;
  billboard?: boolean;
  /** Where it was last asked to open (`front`, `left`, `right`). */
  place?: string;
  /** The player put it where it stands: its game or agent showing it again as before leaves it there. */
  placed?: boolean;
  /** Where it stands; left out while it stands above `on` and goes with it. */
  pose?: WindowPose;
  /** The size the player pulled it to, where it has HTML in it: its width and its content's height, in canvas pixels. */
  size?: [number, number];
}

export interface KeptRecords<T> {
  get(id: string): T | undefined;
  /** The one written last is the last to make room for others. */
  set(id: string, record: T): void;
  delete(id: string): void;
  entries(): Array<[string, T]>;
}

/** So many conversations' windows are remembered, the ones written last. */
export const MAX_CHAT_WINDOWS = 60;
/** For a few rooms, as many as can be open in one (`MAX_WINDOWS` in ui/windows.ts) and some closed ones whose place is remembered. */
export const MAX_ROOM_WINDOWS = 48;
/** A program longer than this is not kept: what is stored stays small, and the window opens again when it is shown. */
export const MAX_KEPT_CODE_CHARS = 40_000;
const MAX_ID_CHARS = 200;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numbers = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(finite);

export function readPose(v: unknown): WindowPose | null {
  if (!isObject(v) || !numbers(v.pos, 3) || !finite(v.yaw)) return null;
  return { pos: [...(v.pos as Vec3Tuple)], yaw: v.yaw };
}

function readChatWindow(v: unknown): KeptChatWindow | null {
  const pose = readPose(v);
  if (!pose || !isObject(v)) return null;
  const { show } = v;
  return {
    ...pose,
    open: v.open === true,
    ...(numbers(v.size, 2) ? { size: [...(v.size as [number, number])] as [number, number] } : {}),
    ...(isObject(show) && show.v === 2 ? { show: { v: 2, chat: show.chat !== false, thoughts: show.thoughts !== false, log: show.log !== false } } : {}),
    ...(v.moved === true ? { moved: true } : {}),
    ...(v.private === true ? { private: true } : {}),
    ...(v.sharedScroll === true ? { sharedScroll: true } : {}),
  };
}

function readRoomWindow(v: unknown): KeptRoomWindow | null {
  if (!isObject(v) || typeof v.code !== 'string' || v.code.length > MAX_KEPT_CODE_CHARS) return null;
  const short = (text: unknown): text is string => typeof text === 'string' && text !== '' && text.length <= MAX_ID_CHARS;
  const pose = readPose(v.pose);
  const closed = v.closed === true;
  // An open one needs its program, a closed one the place it is remembered for.
  if (closed ? !pose || v.placed !== true : v.code === '') return null;
  return {
    code: closed ? '' : v.code,
    ...(closed ? { closed } : {}),
    ...(short(v.by) ? { by: v.by } : {}),
    ...(short(v.on) ? { on: v.on } : {}),
    ...(typeof v.billboard === 'boolean' ? { billboard: v.billboard } : {}),
    ...(short(v.place) ? { place: v.place } : {}),
    ...(v.placed === true ? { placed: true } : {}),
    ...(pose ? { pose } : {}),
    ...(numbers(v.size, 2) ? { size: [...(v.size as [number, number])] as [number, number] } : {}),
  };
}

/**
 * Records by id, read once and written whole at each change. What cannot be read is left out, and storage that
 * is full or refused costs the next reload and nothing now (storedSettings.ts).
 */
export function keptRecords<T>(store: KeptStore, read: (v: unknown) => T | null, max: number): KeptRecords<T> {
  const all = new Map<string, T>();
  try {
    const stored = JSON.parse(store.read() || '[]') as unknown;
    for (const row of Array.isArray(stored) ? stored.slice(-max) : []) {
      const [id, value] = Array.isArray(row) ? (row as unknown[]) : [];
      const record = typeof id === 'string' && id.length <= MAX_ID_CHARS ? read(value) : null;
      if (record) all.set(id as string, record);
    }
  } catch {
    // Not ours to read: nothing is remembered.
  }
  const write = (): void => store.write(JSON.stringify([...all]));
  return {
    get: (id) => all.get(id),
    set(id, record) {
      all.delete(id);
      all.set(id, record);
      for (const oldest of all.keys()) {
        if (all.size <= max) break;
        all.delete(oldest);
      }
      write();
    },
    delete(id) {
      if (all.delete(id)) write();
    },
    entries: () => [...all],
  };
}

export const keptChatWindows = (store: KeptStore): KeptRecords<KeptChatWindow> => keptRecords(store, readChatWindow, MAX_CHAT_WINDOWS);
export const keptRoomWindows = (store: KeptStore): KeptRecords<KeptRoomWindow> => keptRecords(store, readRoomWindow, MAX_ROOM_WINDOWS);
