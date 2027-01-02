/**
 * From what a player picked (a zip, a folder, or files) to a plugin's files: its script, and what lies beside and below
 * it, by path from there. Pure: nothing is run or kept here.
 */
import { readZip } from './zip.ts';

export const MAX_FILES = 500;
export const MAX_BYTES = 500 * 1024 * 1024;

/** A file as the browser's picker gives it: `path` is its name, or where it lies in the folder that was picked. */
export interface PickedFile {
  path: string;
  blob: Blob;
}

export interface PluginFiles {
  /** The script, one of `files`. */
  main: string;
  files: Map<string, Blob>;
}

/** The browser goes by this for what it does not recognise by its first bytes, such as a style sheet. */
const TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  wasm: 'application/wasm', glb: 'model/gltf-binary', gltf: 'model/gltf+json', txt: 'text/plain', woff2: 'font/woff2',
};
export const typeOf = (path: string): string => TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1);
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** What lies in a folder without being part of it: what the system or a tool put there. */
const isNoise = (path: string): boolean => path.split('/').some((part) => part.startsWith('.') || part === 'node_modules' || part === '__MACOSX');

/** A path that stays where the plugin is, as every one from the friend's page has to be. */
export const isPath = (path: string): boolean => path.length <= 200 && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') && !/[\\:\0]/.test(path);

/**
 * The plugin's script: the one named `…plugin.js`, or else the only one. Of several the one that lies highest, since a
 * project has its sources and tools around what it builds.
 */
export function findMain(paths: readonly string[]): string {
  const scripts = paths.filter((path) => /\.m?js$/i.test(path));
  const named = scripts.filter((path) => /(?:^|[./_-])plugin\.m?js$/i.test(path));
  const from = named.length > 0 ? named : scripts;
  if (from.length === 0) throw new Error('there is no plugin in that: a plugin has a .js file');
  const depth = (path: string): number => path.split('/').length;
  const top = Math.min(...from.map(depth));
  const highest = from.filter((path) => depth(path) === top);
  if (highest.length > 1) {
    throw new Error(`there are several scripts in that (${highest.slice(0, 3).map(nameOf).join(', ')}): name the plugin's own plugin.js, or pick it alone`);
  }
  return highest[0]!;
}

/** Throws with words for the player. */
export async function readPicked(picked: readonly PickedFile[]): Promise<PluginFiles> {
  const only = picked.length === 1 ? picked[0]! : null;
  const unpacks = only !== null && /\.zip$/i.test(only.path);
  const found = unpacks
    ? await readZip(only.blob)
    : picked.map(({ path, blob }) => ({ path, size: blob.size, bytes: async () => blob }));
  const all = found.filter(({ path }) => !isNoise(path));
  const script = findMain(all.map(({ path }) => path));
  const root = folderOf(script);
  const mine = all.filter(({ path }) => path.startsWith(root)).map((file) => ({ ...file, path: file.path.slice(root.length) }));
  const odd = mine.find(({ path }) => !isPath(path));
  if (odd) throw new Error(`"${odd.path}" cannot be the name of a file in a plugin`);
  if (mine.length > MAX_FILES) throw new Error(`it has ${mine.length} files, and a plugin can have ${MAX_FILES}`);
  if (mine.reduce((sum, { size }) => sum + size, 0) > MAX_BYTES) throw new Error(`it is larger than the ${MAX_BYTES / 1024 / 1024} MB a plugin can have`);
  // All at once: what takes long is waiting for a turn between the page's frames.
  const files = await Promise.all(mine.map(async ({ path, bytes }) => [path, (await bytes()).slice(0, undefined, typeOf(path))] as const));
  return { main: script.slice(root.length), files: new Map(files) };
}
