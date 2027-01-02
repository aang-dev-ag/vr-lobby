/**
 * The games in the repository's `games/`, which the page brings along, as if they had been read from a folder: what
 * the player has in their own games folder under the same name counts instead. Fetched when the games are listed.
 */
import type { StoredGameFolder } from '../../minimalBridge/contracts.ts';

const texts = import.meta.glob<string>(['../../../../games/*/game.json', '../../../../games/*/*.js'], { import: 'default', query: '?raw' });
const assets = import.meta.glob<string>('../../../../games/*/**/*.{glb,png,jpg,wav,ogg,mp3}', { import: 'default', query: '?inline' });

export async function shippedGames(): Promise<StoredGameFolder[]> {
  const folders = new Map<string, StoredGameFolder>();
  const put = (path: string, text: string): void => {
    const [folder, ...rest] = path.split('/games/').at(-1)!.split('/');
    let one = folders.get(folder!);
    if (!one) folders.set(folder!, (one = { folder: folder!, files: {} }));
    one.files[rest.join('/')] = { text };
  };
  await Promise.all([
    ...Object.entries(texts).map(async ([path, load]) => put(path, await load())),
    // A `data:` address, of which the page keeps what comes after the comma.
    ...Object.entries(assets).map(async ([path, load]) => put(path, (await load()).replace(/^[^,]*,/, ''))),
  ]);
  return [...folders.values()].sort((a, b) => a.folder.localeCompare(b.folder));
}
