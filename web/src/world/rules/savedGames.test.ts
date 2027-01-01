import { describe, expect, it } from 'vitest';
import type { WorldEntity } from '../types.ts';
import { ASSET_FOLDERS_KEY } from './assetFolders.ts';
import { SAVED_GAMES_KEY, SAVED_GAMES_MAX, createSavedGames, type SavedGamesOptions } from './savedGames.ts';
import type { RuleSetInfo, RulesLoadArgs } from './types.ts';

const HASH = 'ab'.repeat(32);

function setup(stored?: string, folders?: string) {
  const storage = new Map<string, string>(stored === undefined ? [] : [[SAVED_GAMES_KEY, stored]]);
  if (folders !== undefined) storage.set(ASSET_FOLDERS_KEY, folders);
  const sets = new Map<string, RulesLoadArgs>();
  const entities = new Map<string, Pick<WorldEntity, 'id' | 'tags'>>();
  const room = new Map<string, { mime: string; bytes: Uint8Array }>([[HASH, { mime: 'image/png', bytes: new Uint8Array([1, 2, 3, 250]) }]]);
  const puts: Array<{ mime?: string; bytes: number[] }> = [];
  const said: string[] = [];
  let changes = 0;
  const opts: SavedGamesOptions = {
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) },
    rules: () => ({
      load(args): RuleSetInfo {
        if (args.script === 'broken') throw new Error('line 1: broken');
        sets.set(String(args.name), args);
        return { name: String(args.name), kind: args.script === undefined ? 'table' : 'script', state: 'running', vars: {}, log: [] };
      },
      unload: (name) => sets.delete(name),
      list: () => [...sets.keys()].map((name): RuleSetInfo => ({ name, kind: 'script', state: 'running', vars: {}, log: [] })),
      friendSets: () => [],
    }),
    store: { entities: () => entities.values() as Iterable<WorldEntity>, remove: (id) => entities.delete(id) },
    assets: {
      put: async (bytes, mime) => void puts.push({ ...(mime !== undefined ? { mime } : {}), bytes: [...bytes] }),
      read: async (hash) => room.get(hash)?.bytes ?? null,
      meta: (hash) => room.get(hash) ?? null,
    },
    say: (text) => said.push(text),
    onChange: () => changes++,
  };
  return { games: createSavedGames(opts), opts, storage, sets, entities, puts, said, changed: () => changes };
}

const golf = { name: 'golf', script: 'world.say("hi")', vars: { score: 0 }, save: { title: 'Redneck Golf', tag: 'rgolf', assets: [HASH] } };

describe('saved games', () => {
  it('loads a set as before when nothing is to be saved', async () => {
    const { games, sets, storage } = setup();
    expect((await games.load({ name: 'plain', script: 'x' })).state).toBe('running');
    expect(sets.get('plain')).toEqual({ name: 'plain', script: 'x' });
    expect(games.list()).toEqual([]);
    expect(storage.size).toBe(0);
  });

  it('keeps a saved game with its assets through a reload, and starts it from the menu', async () => {
    const first = setup();
    await first.games.load(golf);
    expect(first.sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 } });
    expect(first.games.list()).toEqual([{ name: 'golf', title: 'Redneck Golf', running: true, in: 'games' }]);

    // A new page: the rule set is gone, the saved game is not.
    const next = setup(first.storage.get(SAVED_GAMES_KEY));
    expect(next.games.list()).toEqual([{ name: 'golf', title: 'Redneck Golf', running: false, in: 'games' }]);
    await next.games.toggle('golf');
    expect(next.puts).toEqual([{ mime: 'image/png', bytes: [1, 2, 3, 250] }]);
    expect(next.sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 } });
    expect(next.games.list()[0].running).toBe(true);
    expect(next.said).toEqual(['Setting up Redneck Golf.']);
  });

  it('stops a game from the menu and takes its tagged entities out of the room', async () => {
    const { games, sets, entities, said } = setup();
    await games.load(golf);
    entities.set('ladder', { id: 'ladder', tags: ['rgolf'] });
    entities.set('chair', { id: 'chair', tags: ['other'] });
    entities.set('plain', { id: 'plain' });
    await games.toggle('golf');
    expect(sets.has('golf')).toBe(false);
    expect([...entities.keys()]).toEqual(['chair', 'plain']);
    expect(games.list()).toEqual([{ name: 'golf', title: 'Redneck Golf', running: false, in: 'games' }]);
    expect(said.at(-1)).toBe('Redneck Golf is put away.');
  });

  it('saves nothing when the set does not load, and loads nothing when the save is refused', async () => {
    const { games, sets } = setup();
    await expect(games.load({ ...golf, script: 'broken' })).rejects.toThrow('broken');
    expect(games.list()).toEqual([]);
    await expect(games.load({ ...golf, save: { title: '' } })).rejects.toThrow('save.title');
    await expect(games.load({ ...golf, save: { title: 'Golf', tag: 'Not A Tag' } })).rejects.toThrow('save.tag');
    await expect(games.load({ ...golf, save: { title: 'Golf', assets: ['cd'.repeat(32)] } })).rejects.toThrow('does not have');
    await expect(games.load({ ...golf, save: 'yes' })).rejects.toThrow('save must be an object');
    expect(sets.size).toBe(0);
  });

  it('replaces a game saved under the same name, has room for a few, and forgets', async () => {
    const { games } = setup();
    for (let i = 0; i < SAVED_GAMES_MAX; i++) await games.load({ name: `game${i}`, script: 'x', save: { title: `Game ${i}` } });
    await games.load({ name: 'game0', script: 'y', save: { title: 'Renamed' } });
    expect(games.list().map((g) => g.title)).toContain('Renamed');
    expect(games.list()).toHaveLength(SAVED_GAMES_MAX);
    await expect(games.load({ name: 'one-more', script: 'x', save: { title: 'One more' } })).rejects.toThrow('forget');
    expect(games.forget('game1')).toBe(true);
    expect(games.forget('game1')).toBe(false);
    expect(games.list()).toHaveLength(SAVED_GAMES_MAX - 1);
  });

  it('deletes a game for the player: stopped, taken out of the room and forgotten', async () => {
    const { games, sets, entities, said } = setup();
    await games.load({ name: 'toss', script: 'x', save: { title: 'Toss', tag: 'toss' } });
    entities.set('ring', { id: 'ring', tags: ['toss'] });
    entities.set('lamp', { id: 'lamp' });
    games.delete('toss');
    expect(games.list()).toEqual([]);
    expect(sets.size).toBe(0);
    expect([...entities.keys()]).toEqual(['lamp']);
    expect(said).toContain('Toss is deleted.');
  });

  it('tells the player when a saved game cannot start, and ignores what is not a saved game', async () => {
    const stored = JSON.stringify([{ name: 'bad', title: 'Bad', script: 'broken', assets: [] }, { name: 'UPPER', title: 'x', script: 'x', assets: [] }, 7]);
    const { games, said } = setup(stored);
    expect(games.list()).toEqual([{ name: 'bad', title: 'Bad', running: false, in: 'games' }]);
    await games.toggle('bad');
    expect(said.at(-1)).toBe('Bad could not start: line 1: broken');
    await games.toggle('nothing');
    expect(setup('not json').games.list()).toEqual([]);
  });

  it('keeps that a script is shared, so that the game is shared again when started from the menu', async () => {
    const first = setup();
    await first.games.load({ ...golf, shared: true });
    expect(first.sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 }, shared: true });
    const next = setup(first.storage.get(SAVED_GAMES_KEY));
    await next.games.toggle('golf');
    expect(next.sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 }, shared: true });

    // Saved without it, or by a page from before: not shared.
    const plain = setup();
    await plain.games.load({ ...golf, shared: false });
    const later = setup(plain.storage.get(SAVED_GAMES_KEY));
    await later.games.toggle('golf');
    expect(later.sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 } });
  });
});

/** As a page from before there were folders left them: no word of a folder anywhere. */
const BEFORE_FOLDERS = JSON.stringify([
  { name: 'golf', title: 'Redneck Golf', tag: 'rgolf', script: 'world.say("hi")', vars: { score: 0 }, assets: [{ mime: 'image/png', data_b64: 'AQID+g==' }] },
  { name: 'sunset', title: 'Art: Sunset Drive', tag: 'g-sunset', script: 'world.spawn({})', assets: [] },
  { name: 'toss', title: 'Ring toss', rules: [], assets: [] },
]);

describe('the folders of what is saved', () => {
  it('carries over what was saved before there were folders: all of it, art by its title, the rest as games', async () => {
    const { games, storage, puts, sets } = setup(BEFORE_FOLDERS);
    expect(games.list()).toEqual([
      { name: 'golf', title: 'Redneck Golf', running: false, in: 'games' },
      { name: 'sunset', title: 'Art: Sunset Drive', running: false, in: 'art' },
      { name: 'toss', title: 'Ring toss', running: false, in: 'games' },
    ]);
    expect(games.folders()).toEqual(['games', 'art', 'experiments']);
    // Reading changes nothing that is stored, and each starts as it did.
    expect(storage.get(SAVED_GAMES_KEY)).toBe(BEFORE_FOLDERS);
    expect(storage.has(ASSET_FOLDERS_KEY)).toBe(false);
    await games.toggle('golf');
    expect(puts).toEqual([{ mime: 'image/png', bytes: [1, 2, 3, 250] }]);
    expect(sets.get('golf')).toEqual({ name: 'golf', script: 'world.say("hi")', vars: { score: 0 } });
    await games.toggle('sunset');
    expect(sets.get('sunset')).toEqual({ name: 'sunset', script: 'world.spawn({})' });
  });

  it('lets the player move a thing, also into a folder of their own, and keeps that through a reload', () => {
    const first = setup(BEFORE_FOLDERS);
    first.games.file('sunset', 'games');
    first.games.addFolder('  Sculptures ');
    first.games.file('toss', 'sculptures');
    expect(first.games.list().map((g) => g.in)).toEqual(['games', 'games', 'sculptures']);
    expect(first.storage.get(SAVED_GAMES_KEY)).toBe(BEFORE_FOLDERS);

    const next = setup(BEFORE_FOLDERS, first.storage.get(ASSET_FOLDERS_KEY));
    expect(next.games.list().map((g) => g.in)).toEqual(['games', 'games', 'sculptures']);
    expect(next.games.folders()).toEqual(['games', 'art', 'experiments', 'sculptures']);
  });

  it('files what an agent saves where it says, makes that folder, and leaves it there when saved again', async () => {
    const { games } = setup();
    await games.load({ name: 'dune', script: 'x', save: { title: 'Dune at dusk', in: 'Art' } });
    await games.load({ name: 'orbit', script: 'x', save: { title: 'Orbits', in: 'physics toys' } });
    expect(games.list().map((g) => [g.name, g.in])).toEqual([['dune', 'art'], ['orbit', 'physics toys']]);
    expect(games.folders()).toEqual(['games', 'art', 'experiments', 'physics toys']);
    await games.load({ name: 'orbit', script: 'y', save: { title: 'Orbits' } });
    expect(games.list()[1]).toMatchObject({ name: 'orbit', in: 'physics toys' });
  });

  it('refuses a folder that cannot be one before anything is loaded or saved', async () => {
    const { games, sets } = setup();
    await expect(games.load({ name: 'bad', script: 'x', save: { title: 'Bad', in: '../up' } })).rejects.toMatchObject({ code: 'invalid' });
    expect(sets.size).toBe(0);
    expect(games.list()).toEqual([]);
  });

  it('forgets where a deleted thing was, and tells the player why a folder could not be made', async () => {
    const { games, storage, said } = setup();
    await games.load({ name: 'dune', script: 'x', save: { title: 'Dune', in: 'art' } });
    games.delete('dune');
    expect(JSON.parse(storage.get(ASSET_FOLDERS_KEY)!)).toEqual({ folders: [], filed: {} });
    games.addFolder('??');
    expect(said.at(-1)).toContain("a folder's name");
  });

  it('puts a game that is files where its game.json says', () => {
    const { opts } = setup();
    const folder = { games: [{ name: 'mural', title: 'Mural', in: 'art' }, { name: 'pong', title: 'Pong' }], problems: [], refresh: async () => {}, open: async () => { throw new Error('unused'); } };
    const games = createSavedGames({ ...opts, folder });
    expect(games.list().map((g) => [g.name, g.in, g.folder])).toEqual([['mural', 'art', true], ['pong', 'games', true]]);
    games.file('pong', 'experiments');
    expect(games.list()[1]!.in).toBe('experiments');
  });
});
