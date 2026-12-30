/** Settings kept in the browser. */
import { browserKeys } from './store/kept.ts';

export function readStored(key: string): string {
  try {
    return browserKeys.getItem(key) ?? '';
  } catch {
    return '';
  }
}

export function writeStored(key: string, value: string): void {
  try {
    browserKeys.setItem(key, value);
  } catch {
    // storage unavailable (private mode) — settings just won't persist
  }
}
