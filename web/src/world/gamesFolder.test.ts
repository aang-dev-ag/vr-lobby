import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGamesFolder } from './gamesFolder.ts';
import type { BridgeFiles } from './gamesFolderTypes.ts';

/** A folder with one game, `toss`. */
const files: BridgeFiles = {
  list: async (path) => (path === 'games' ? [{ name: 'toss', dir: true }] : [{ name: 'game.json', dir: false }, { name: 'a.js', dir: false }]),
  text: async (path) => (path.endsWith('game.json') ? '{"title":"Ring toss","script":"a.js"}' : '1;'),
  base64: async () => '',
};

describe('the door to the games folder', () => {
  afterEach(() => vi.restoreAllMocks());

  it('knows of nothing until it is asked, and then of the games of the page, with no bridge', async () => {
    const changed = vi.fn();
    const door = createGamesFolder(changed);
    door.attach(null);
    expect([door.games, door.problems]).toEqual([[], []]);
    await door.refresh();
    expect(await door.behaviors()).toEqual([]);
    expect(await door.behavior('x')).toBeNull();
    await expect(door.open('toss')).rejects.toMatchObject({ code: 'not_found' });
    expect(door.games.map((g) => g.name)).toEqual(['block-pyramid', 'bucket-blitz']);
    expect((await door.open('bucket-blitz')).assets).toHaveLength(2);
    expect(door.problems).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('reads the folder when the bridge connects, without being asked', async () => {
    const changed = vi.fn();
    const door = createGamesFolder(changed);
    door.attach(files);
    await vi.waitFor(() => expect(door.games[0]).toMatchObject({ name: 'toss', title: 'Ring toss' }));
    expect(changed).toHaveBeenCalledTimes(2);
    expect((await door.open('toss')).script).toBe('1;');
  });
});
