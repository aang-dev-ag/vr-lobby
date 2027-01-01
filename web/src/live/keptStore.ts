/**
 * The door to what this browser keeps of the room's windows (keptWindows.ts): small enough to be in the page from
 * the start, while what reads and checks the records comes with what draws the windows.
 */
import { readStored, writeStored } from '../storedSettings.ts';

/** One key of the browser's, read and written whole. */
export interface KeptStore {
  read: () => string | null;
  write: (value: string) => void;
}

export const CHAT_WINDOWS_KEY = 'vr-lobby.windows.chats';
export const ROOM_WINDOWS_KEY = 'vr-lobby.windows.room';

export const browserKept = (key: string): KeptStore => ({ read: () => readStored(key), write: (value) => writeStored(key, value) });

/** Whether anything is written under it: an empty list is not. */
export const keepsAny = (store: KeptStore): boolean => (store.read() ?? '').length > 2;
