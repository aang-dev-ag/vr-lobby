/**
 * Which plugins this player has, by the id each has given itself: what its files are, by their hash. The files lie with
 * the page's others (files/store.ts). Each of the two players has a list of their own; one that is shared is offered
 * to the friend whenever a newer file of it is added (host.ts).
 */
import { toHex } from '../world/assets/chunkCodec.ts';
import { isObject } from '../shared/json.ts';
import { defineKind } from '../store/store.ts';
import { isPath } from './bundle.ts';

export interface KeptFile {
  path: string;
  /** SHA-256, in hex. */
  hash: string;
  size: number;
}

export interface KeptPlugin {
  name: string;
  about: string;
  /** The script, one of `files`. */
  main: string;
  files: KeptFile[];
  /** Of all files: two players with the same have the same plugin. */
  hash: string;
  /** Shared with the friend, or from them: a newer file is offered to them. */
  shared?: true;
  /** The friend it came from. */
  from?: string;
}

const HASH = /^[0-9a-f]{64}$/;

const readFile = (raw: unknown): KeptFile | null =>
  isObject(raw) && typeof raw.path === 'string' && isPath(raw.path) && typeof raw.hash === 'string' && HASH.test(raw.hash) && typeof raw.size === 'number'
    ? { path: raw.path, hash: raw.hash, size: raw.size }
    : null;

/** Null where one of them is not what it has to be. */
export function readFiles(raw: unknown): KeptFile[] | null {
  if (!Array.isArray(raw)) return null;
  const files = raw.map(readFile);
  return files.length > 0 && files.every((file) => file !== null) ? files : null;
}

/** By its id. `plugin` was the kind of 2027-01-01, by web address; nothing reads that any more. */
export const pluginKind = defineKind<KeptPlugin>({
  name: 'pluginFiles',
  read(raw) {
    const files = isObject(raw) ? readFiles(raw.files) : null;
    if (!isObject(raw) || !files || typeof raw.hash !== 'string' || typeof raw.name !== 'string' || !files.some(({ path }) => path === raw.main)) return null;
    return {
      name: raw.name,
      about: typeof raw.about === 'string' ? raw.about : '',
      main: raw.main as string,
      files,
      hash: raw.hash,
      ...(raw.shared === true ? { shared: true as const } : {}),
      ...(typeof raw.from === 'string' ? { from: raw.from } : {}),
    };
  },
});

export async function hashOfFiles(files: readonly KeptFile[]): Promise<string> {
  const list = files.map(({ path, hash }) => `${path}\n${hash}\n`).sort();
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(list.join('')))));
}
