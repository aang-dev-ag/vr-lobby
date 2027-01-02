/** Small helpers for the text that agents and players write. Lengths are UTF-16 code units, as the page counts them. */
import { WorldError } from '../../../world/types.ts';

/** At most `max` units, never ending in half a character. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Whether there is a link or a URL in it: what is spoken aloud and shown as a caption may have none. */
export function containsLink(text: string): boolean {
  return (
    /(https?|file|ftp):\/\//i.test(text) ||
    /(^|[\s([<"'])www\.[a-z0-9]/i.test(text) ||
    /\[[^\]]*\]\((?!\s*\))[^)]*[./:][^)]*\)/.test(text)
  );
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text of a file, without a byte order mark; throws a `WorldError` where it is not UTF-8. */
export function fileText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new WorldError('invalid', 'the file is not UTF-8 text');
  }
}
