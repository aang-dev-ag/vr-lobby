/**
 * The files of plugins: fetched, known by their hash, kept in this browser, and made into a module. A page runs the
 * file with the hash that was written down when the plugin was added (kept.ts), from its own copy, from the address,
 * or from the friend's page when the address has another one by now. So both pages run the same, and an address whose
 * owner changes it, or that is gone, changes nothing until a player presses Update.
 */
import { hashAsset } from '../world/assets/chunkCodec.ts';

/** As long as a message between the pages may be, less what goes around it. */
export const MAX_CODE_CHARS = 6 * 1024 * 1024;
const CACHE = 'vr-lobby-plugins';
const FETCH_MS = 20_000;

export interface PluginCode {
  text: string;
  hash: string;
}

export const hashOf = (text: string): Promise<string> => hashAsset(new TextEncoder().encode(text));

/** The copies this browser keeps, by hash. Without one (a private window) the address is asked each time. */
export interface Copies {
  get(hash: string): Promise<string | null>;
  put(hash: string, text: string): Promise<void>;
  /** Forgets all others. */
  only(hashes: ReadonlySet<string>): Promise<void>;
}

export function browserCopies(): Copies {
  const open = (): Promise<Cache> => caches.open(CACHE);
  const key = (hash: string): string => new URL(`/plugin-copy/${hash}`, window.location.origin).href;
  const quietly = async <T>(run: () => Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      console.warn('[plugins] the browser keeps no copy:', err);
      return otherwise;
    }
  };
  return {
    get: (hash) => quietly(async () => (await (await (await open()).match(key(hash)))?.text()) ?? null, null),
    put: (hash, text) => quietly(async () => (await open()).put(key(hash), new Response(text)), undefined),
    only: (hashes) =>
      quietly(async () => {
        const cache = await open();
        for (const request of await cache.keys()) if (!hashes.has(request.url.slice(request.url.lastIndexOf('/') + 1))) await cache.delete(request);
      }, undefined),
  };
}

/** What is at the address now. Throws with words for the player. */
export async function fetchCode(url: string, get: typeof fetch = fetch): Promise<PluginCode> {
  let response: Response;
  try {
    response = await get(url, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(FETCH_MS) });
  } catch {
    throw new Error('the address does not answer, or it does not let other pages read it (CORS)');
  }
  if (!response.ok) throw new Error(`the address answers with an error (${response.status})`);
  const text = await response.text();
  if (/^\s*<(?:!doctype|html)/i.test(text)) throw new Error('there is a web page at that address, not a plugin file');
  if (text.length > MAX_CODE_CHARS) throw new Error('the file is too large');
  return { text, hash: await hashOf(text) };
}

export interface CodeSources {
  copies: Copies;
  fetched?: (url: string) => Promise<PluginCode>;
  /** The file with this hash from the friend's page; null when there is no friend, or they have it not. */
  fromFriend: (hash: string) => Promise<string | null>;
}

/** The file of `hash`. Throws when nobody has it any more. */
export async function findCode(url: string, hash: string, { copies, fetched = fetchCode, fromFriend }: CodeSources): Promise<string> {
  const copy = await copies.get(hash);
  if (copy !== null && (await hashOf(copy)) === hash) return copy;
  let why = 'the file at its address has changed since it was added; Update takes the new one, for both of you';
  let text: string | null = null;
  try {
    const now = await fetched(url);
    if (now.hash === hash) text = now.text;
  } catch (err) {
    why = err instanceof Error ? err.message : String(err);
  }
  if (text === null) {
    const theirs = await fromFriend(hash);
    if (theirs === null || (await hashOf(theirs)) !== hash) throw new Error(why);
    text = theirs;
  }
  await copies.put(hash, text);
  return text;
}

/** Runs the file as a module. The comment gives it its address in the browser's tools. */
export async function importCode(text: string, url: string): Promise<unknown> {
  const address = URL.createObjectURL(new Blob([text, `\n//# sourceURL=${url}\n`], { type: 'text/javascript' }));
  try {
    return await import(/* @vite-ignore */ address);
  } finally {
    URL.revokeObjectURL(address);
  }
}
