/**
 * The windows that stand in the room and where the player put them, kept in this browser so that a reload of the
 * page and a live update give them back as they were left: open, in their place, as large as they were pulled.
 *
 * Two kinds are kept here, each under a name that stays the same across a reload: the conversations' windows
 * (world/chatWindow.ts, by the agent's `home` and the seat, as the bodies' places are in world/bodyPlaces.ts) and
 * the windows agents and games put up with `window_show` (world/roomUiImpl.ts, by their id). The agent's panel
 * has its place with the rest of what the tab shows (reloadKept.ts).
 *
 * Fetched with what draws the windows (world/chatWindowImpl.ts, world/roomUiImpl.ts): the page has only the door
 * to what the browser keeps from the start (keptStore.ts), as its first download has no room for more.
 */
import type { Vec3Tuple } from '../protocol/packets.ts';
import type { KeptStore } from './keptStore.ts';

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
  show?: { thoughts: boolean; log: boolean };
  /** The player keeps it to themselves. */
  private?: boolean;
}

/** A window put up with `window_show`, while it is open. */
export interface KeptRoomWindow {
  /** Its program as it is now, patches included. */
  code: string;
  /** The agent it is of. */
  by?: string;
  /** The thing it stands on. */
  on?: string;
  billboard?: boolean;
  /** Where the player put it; left out while it stands where it opened. */
  pose?: WindowPose;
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
/** As many as can be open (`MAX_WINDOWS` in ui/windows.ts). */
export const MAX_ROOM_WINDOWS = 8;
/** A program longer than this is not kept: what is stored stays small, and the window opens again when it is shown. */
export const MAX_KEPT_CODE_CHARS = 40_000;
const MAX_ID_CHARS = 200;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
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
    ...(isObject(show) ? { show: { thoughts: show.thoughts === true, log: show.log === true } } : {}),
    ...(v.private === true ? { private: true } : {}),
  };
}

function readRoomWindow(v: unknown): KeptRoomWindow | null {
  if (!isObject(v) || typeof v.code !== 'string' || v.code === '' || v.code.length > MAX_KEPT_CODE_CHARS) return null;
  const short = (text: unknown): text is string => typeof text === 'string' && text !== '' && text.length <= MAX_ID_CHARS;
  const pose = readPose(v.pose);
  return {
    code: v.code,
    ...(short(v.by) ? { by: v.by } : {}),
    ...(short(v.on) ? { on: v.on } : {}),
    ...(typeof v.billboard === 'boolean' ? { billboard: v.billboard } : {}),
    ...(pose ? { pose } : {}),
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
