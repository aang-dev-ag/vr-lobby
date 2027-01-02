import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSavedGames } from '../../world/rules/savedGames.ts';
import type { RulesLoadArgs, RuleSetInfo } from '../../world/rules/types.ts';
import type { WorldBehaviorsMessage, WorldEntity } from '../../world/types.ts';
import { createBehaviorExchange } from '../../agents/host/mcp/behaviorExchange.ts';
import { createBehaviorStore } from '../../agents/host/mcp/behaviors.ts';
import { jsonOf, memoryStorage, setup, textOf } from '../../agents/host/mcp/mcp.testhelper.ts';
import { createBridgeFiles, readBlob } from './bridgeFiles.ts';
import { fakeFolder, type FakeFolder } from './folder.testhelper.ts';
import { createFolderReader, LOOK_EVERY_MS, MAX_FOLDERS, WAIT_MS } from './folderReader.ts';

const TOSS = {
  'games/toss/game.json': JSON.stringify({
    title: 'Ring toss',
    tag: 'g-toss',
    shared: true,
    vars: { rings: 3 },
    script: 'main.js',
    behaviors: [{ name: 'thrower', about: 'throws rings', vars: { speed: 2 }, script: 'thrower.js' }],
  }),
  'games/toss/main.js': 'world.log("one");',
  'games/toss/thrower.js': 'world.log("throw");',
};
const BROKEN = { 'games/broken/game.json': JSON.stringify({ title: 'Broken', script: 'gone.js' }) };

let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A page's games folder over a bridge's; `storage` may be that of an earlier page. */
async function page(folder: FakeFolder | null, storage = memoryStorage()) {
  const clock = { ms: 1000 };
  const changed = vi.fn();
  const games = createFolderReader({ changed, openStorage: async () => storage, now: () => clock.ms });
  games.attach(folder && createBridgeFiles(folder.transport));
  await games.refresh();
  return { games, storage, clock, changed };
}

const names = (games: { games: ReadonlyArray<{ name: string }> }): string[] => games.games.map((g) => g.name);

/** The wrist menu's list over a games folder, with a rules host that only remembers. */
function menu(folder: Awaited<ReturnType<typeof page>>['games'], saved = '[]') {
  const sets = new Map<string, RulesLoadArgs>();
  const entities = new Map<string, Pick<WorldEntity, 'id' | 'tags'>>();
  const said: string[] = [];
  const put: Uint8Array[] = [];
  const menuGames = createSavedGames({
    storage: { getItem: () => saved, setItem: (_key, text) => void (saved = text) },
    rules: () => ({
      load(args): RuleSetInfo {
        sets.set(String(args.name), args);
        return { name: String(args.name), kind: 'script', state: 'running', vars: {}, log: [] };
      },
      unload: (name) => sets.delete(name),
      list: () => [...sets.keys()].map((name): RuleSetInfo => ({ name, kind: 'script', state: 'running', vars: {}, log: [] })),
      friendSets: () => [],
    }),
    store: { entities: () => entities.values() as Iterable<WorldEntity>, remove: (id) => entities.delete(id) },
    assets: { put: async (bytes) => void put.push(bytes), read: async () => null, meta: () => null },
    folder,
    say: (text) => said.push(text),
  });
  return { menu: menuGames, sets, entities, said, put };
}

describe('reading the games folder', () => {
  it('takes the games that are right and says what is wrong with the others', async () => {
    const { games } = await page(fakeFolder({ ...TOSS, ...BROKEN, 'games/notes/readme.txt': 'no game', 'games/loose.txt': 'x' }));
    expect(names(games)).toEqual(['toss']);
    expect(games.problems).toEqual(['games/broken/game.json: gone.js: not a file in the allowed folders']);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('games/broken/game.json'));
  });

  it('reads a script that comes in several pieces, and no other text than UTF-8', async () => {
    const script = `// ${'ключ 🎈 '.repeat(500)}`;
    const folder = fakeFolder({ ...TOSS, 'games/toss/main.js': script });
    folder.piece = 1000;
    const { games } = await page(folder);
    expect((await games.open('toss')).script).toBe(script);
    expect(folder.asked.filter((path) => path === 'games/toss/main.js').length).toBeGreaterThan(5);
    folder.write('games/toss/main.js', new Uint8Array([0x61, 0xff, 0xfe]));
    await expect(games.open('toss')).rejects.toThrow('not UTF-8');
  });

  it.each([
    ['../secret.js'],
    ['/etc/passwd'],
    ['C:/Users/x.js'],
    ['..\\secret.js'],
    ['~/x.js'],
    ['a/../../x.js'],
    ['./main.js'],
    [''],
    [7],
  ])('refuses the script path %s without asking for it', async (script) => {
    const folder = fakeFolder({ 'games/g/game.json': JSON.stringify({ title: 'G', script }) });
    const { games } = await page(folder);
    expect(games.games).toEqual([]);
    expect(games.problems[0]).toContain("in the game's own folder");
    expect(folder.asked).toEqual(['games', 'games/g', 'games/g/game.json']);
  });

  it('refuses the path of a behavior too, which leaves only that behavior out', async () => {
    const json = { title: 'G', script: 'a.js', behaviors: [{ name: 'out', about: 'x', script: '../../x.js' }, { name: 'in', about: 'x', script: 'lib/b.js' }] };
    const { games } = await page(fakeFolder({ 'games/g/game.json': JSON.stringify(json), 'games/g/a.js': '1;', 'games/g/lib/b.js': '2;' }));
    expect(names(games)).toEqual(['g']);
    expect((await games.behaviors()).map((b) => b.name)).toEqual(['in']);
    expect(games.problems).toEqual([expect.stringContaining('behaviors[0]')]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a title', { title: 'x'.repeat(29) }, 'title'],
    ['a name', { name: 'Not A Name' }, 'name'],
    ['a tag', { tag: 'No Tag' }, 'tag'],
    ['shared', { shared: 'yes' }, 'shared'],
    ['variables', { vars: { id: 1 } }, 'vars'],
    ['behaviors', { behaviors: {} }, 'behaviors'],
  ])('refuses what rules_load would: %s', async (_what, wrong, says) => {
    const { games } = await page(fakeFolder({ 'games/g/game.json': JSON.stringify({ title: 'G', script: 'a.js', ...wrong }), 'games/g/a.js': '1;' }));
    expect(games.games).toEqual([]);
    expect(games.problems[0]).toContain(says);
  });

  it('refuses a script that is too long or empty, a file that is no JSON, and the second of a name', async () => {
    const { games } = await page(
      fakeFolder({
        'games/a/game.json': '{',
        'games/b/game.json': JSON.stringify({ title: 'B', script: 'b.js' }),
        'games/b/b.js': 'x'.repeat(65_537),
        'games/c/game.json': JSON.stringify({ title: 'C', script: 'c.js' }),
        'games/c/c.js': ' \n',
        'games/d/game.json': JSON.stringify({ title: 'D', script: 'd.js' }),
        'games/d/d.js': '1;',
        'games/e/game.json': JSON.stringify({ title: 'E', name: 'd', script: 'e.js' }),
        'games/e/e.js': '1;',
      }),
    );
    expect(games.games).toEqual([expect.objectContaining({ name: 'd', title: 'D' })]);
    expect(games.problems).toHaveLength(4);
  });

  it('takes a number of games at most', async () => {
    const many = Array.from({ length: MAX_FOLDERS + 2 }, (_, i) => [
      [`games/g${i}/game.json`, JSON.stringify({ title: `G${i}`, script: 'a.js' })],
      [`games/g${i}/a.js`, '1;'],
    ]).flat() as Array<[string, string]>;
    const { games } = await page(fakeFolder(Object.fromEntries(many)));
    expect(games.games).toHaveLength(MAX_FOLDERS);
    expect(games.problems).toEqual([expect.stringContaining('2 more folders')]);
  });
});

describe('the games that come with the page', () => {
  const ours = { folder: 'toss', files: { 'game.json': { text: '{"title":"Of the page","script":"m.js"}' }, 'm.js': { text: 'page' } } };
  const shipped = async () => [ours, { ...ours, folder: 'other' }];
  const open = async (folder: FakeFolder | null) => {
    const games = createFolderReader({ changed: () => undefined, openStorage: async () => memoryStorage(), shipped });
    games.attach(folder && createBridgeFiles(folder.transport));
    await games.refresh();
    return games;
  };

  it('are there without a folder', async () => {
    const games = await open(null);
    expect(names(games)).toEqual(['toss', 'other']);
    expect(await games.open('toss')).toMatchObject({ title: 'Of the page', script: 'page' });
  });

  it('give way to one of the player under the same name, which is no problem to speak of', async () => {
    const games = await open(fakeFolder(TOSS));
    expect(names(games)).toEqual(['toss', 'other']);
    expect((await games.open('toss')).title).toBe('Ring toss');
    expect((await games.open('other')).script).toBe('page');
    expect(games.problems).toEqual([]);
  });
});

describe('looking again', () => {
  it('happens when asked, not more often than every ten seconds, and reads only what changed', async () => {
    const folder = fakeFolder(TOSS);
    const { games, clock } = await page(folder);
    folder.asked.length = 0;
    folder.write('games/new/game.json', JSON.stringify({ title: 'New', script: 'n.js' }));
    folder.write('games/new/n.js', '1;');
    clock.ms += LOOK_EVERY_MS - 1;
    await games.refresh();
    await games.behaviors();
    expect(folder.asked).toEqual([]);
    expect(names(games)).toEqual(['toss']);
    clock.ms += 1;
    await Promise.all([games.refresh(), games.refresh()]);
    expect(names(games)).toEqual(['toss', 'new']);
    expect(folder.asked).toEqual(['games', 'games/toss', 'games/new', 'games/new/game.json', 'games/new/n.js']);
  });

  it('tells of a change once, and of a problem once', async () => {
    const folder = fakeFolder({ ...TOSS, ...BROKEN });
    const { games, clock } = await page(folder);
    const said = warned.mock.calls.length;
    clock.ms += LOOK_EVERY_MS;
    await games.refresh();
    expect(warned.mock.calls.length).toBe(said);
  });

  it('forgets a game whose folder was deleted, also in the browser', async () => {
    const folder = fakeFolder(TOSS);
    const { games, clock, storage } = await page(folder);
    for (const path of Object.keys(TOSS)) folder.remove(path);
    clock.ms += LOOK_EVERY_MS;
    await games.refresh();
    expect(games.games).toEqual([]);
    expect(await storage.list('games')).toEqual([]);
  });

  it('does not hold up who asks when the bridge is slow', async () => {
    const folder = fakeFolder(TOSS);
    const { games, clock } = await page(folder);
    vi.useFakeTimers();
    (folder.transport as { request: unknown }).request = () => new Promise(() => undefined);
    clock.ms += LOOK_EVERY_MS;
    const asked = games.behaviors();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect((await asked).map((b) => b.name)).toEqual(['thrower']);
  });

  it('reads every file where the bridge does not say when it changed', async () => {
    const folder = fakeFolder(TOSS);
    folder.dated = false;
    const { games, clock } = await page(folder);
    folder.write('games/toss/thrower.js', '3;');
    clock.ms += LOOK_EVERY_MS;
    await games.refresh();
    expect((await games.behaviors())[0]!.script).toBe('3;');
  });
});

describe('without the bridge', () => {
  it('goes on with what was read last, also on a page that never had one', async () => {
    const folder = fakeFolder(TOSS);
    const first = await page(folder);
    const next = await page(null, first.storage);
    expect(names(next.games)).toEqual(['toss']);
    expect(await next.games.open('toss')).toEqual({ name: 'toss', title: 'Ring toss', tag: 'g-toss', shared: true, vars: { rings: 3 }, script: 'world.log("one");' });
    expect(await next.games.behavior('thrower')).toMatchObject({ script: 'world.log("throw");', game: 'Ring toss' });
    // What was kept is not read again where the files are as they were.
    folder.asked.length = 0;
    await page(folder, first.storage);
    expect(folder.asked).toEqual(['games', 'games/toss']);
  });

  it('keeps the games when a look fails, and starts one as it was', async () => {
    const folder = fakeFolder(TOSS);
    const { games, clock } = await page(folder);
    folder.down = new Error('The bridge disconnected.');
    clock.ms += LOOK_EVERY_MS;
    await games.refresh();
    expect(names(games)).toEqual(['toss']);
    expect((await games.open('toss')).script).toBe('world.log("one");');
    games.attach(null);
    expect((await games.open('toss')).script).toBe('world.log("one");');
  });

  it('is what a bridge counts as that reads no files, or is too old to list them', () => {
    expect(createBridgeFiles(fakeFolder(TOSS, { file_read: false }).transport)).toBeNull();
    expect(createBridgeFiles(fakeFolder(TOSS, { version: 2 }).transport)).toBeNull();
  });

  it('gives a file as it is for sharing, whole or not at all', async () => {
    const text = 'x'.repeat(300_000);
    const { transport } = fakeFolder({ 'maps/cave.txt': text });
    expect(await (await readBlob(transport, 'maps/cave.txt', 300_000)).text()).toBe(text);
    await expect(readBlob(transport, 'maps/cave.txt', 299_999)).rejects.toMatchObject({ code: 'limit' });
    await expect(readBlob(transport, 'maps/none.txt', 10)).rejects.toMatchObject({ code: 'not_found' });
    await expect(readBlob(fakeFolder({}, { file_read: false }).transport, 'a', 10)).rejects.toMatchObject({ code: 'disabled' });
  });

  it('works where the browser keeps nothing', async () => {
    const games = createFolderReader({ changed: () => undefined, openStorage: () => Promise.reject(new Error('blocked')) });
    games.attach(createBridgeFiles(fakeFolder(TOSS).transport));
    await games.refresh();
    expect(names(games)).toEqual(['toss']);
  });
});

describe('a game of the folder on the wrist menu', () => {
  it('is started and stopped as a saved one is, from the file as it is then', async () => {
    const folder = fakeFolder(TOSS);
    const { games } = await page(folder);
    const { menu: list, sets, entities, said } = menu(games);
    expect(list.list()).toEqual([{ name: 'toss', title: 'Ring toss', running: false, in: 'games', folder: true }]);
    await list.toggle('toss');
    expect(sets.get('toss')).toEqual({ name: 'toss', script: 'world.log("one");', shared: true, vars: { rings: 3 } });
    entities.set('ring', { id: 'ring', tags: ['g-toss'] });
    entities.set('lamp', { id: 'lamp' });
    await list.toggle('toss');
    expect([sets.size, [...entities.keys()]]).toEqual([0, ['lamp']]);
    expect(said).toEqual(['Setting up Ring toss.', 'Ring toss is put away.']);

    folder.write('games/toss/main.js', 'world.log("two");');
    await list.toggle('toss');
    expect(sets.get('toss')).toMatchObject({ script: 'world.log("two");' });
  });

  it('says why it cannot start any more', async () => {
    const folder = fakeFolder(TOSS);
    const { games } = await page(folder);
    const { menu: list, sets, said } = menu(games);
    folder.remove('games/toss/main.js');
    await list.toggle('toss');
    expect(sets.size).toBe(0);
    expect(said.at(-1)).toMatch(/^Ring toss could not start: .*main\.js/);
  });

  it('can be stopped as it was started, whatever became of its files', async () => {
    const folder = fakeFolder(TOSS);
    const { games, clock } = await page(folder);
    const { menu: list, entities } = menu(games);
    await list.toggle('toss');
    entities.set('ring', { id: 'ring', tags: ['g-toss'] });
    for (const path of Object.keys(TOSS)) folder.remove(path);
    clock.ms += LOOK_EVERY_MS;
    await games.refresh();
    expect(list.list()).toEqual([{ name: 'toss', title: 'Ring toss', running: true, in: 'games', folder: true }]);
    await list.toggle('toss');
    expect([list.list(), entities.size]).toEqual([[], 0]);
  });

  it('takes the place of a saved game of the same name, which stays in the browser', async () => {
    const { games } = await page(fakeFolder(TOSS));
    const saved = [{ name: 'toss', title: 'Old toss', script: '0;', assets: [] }, { name: 'golf', title: 'Golf', script: '0;', assets: [] }];
    const { menu: list, sets } = menu(games, JSON.stringify(saved));
    expect(list.list()).toEqual([
      { name: 'golf', title: 'Golf', running: false, in: 'games' },
      { name: 'toss', title: 'Ring toss', running: false, in: 'games', folder: true },
    ]);
    await list.toggle('toss');
    expect(sets.get('toss')).toMatchObject({ script: 'world.log("one");' });
    // Forgetting is of the saved one only.
    expect([list.forget('toss'), list.forget('toss')]).toEqual([true, false]);
    expect(list.list().map((g) => g.title)).toEqual(['Golf', 'Ring toss']);
  });
});

describe('the behaviors of the folder’s games', () => {
  it('are listed, read and loaded, after the saved and the built-in ones', async () => {
    const json = JSON.stringify({ title: 'G', script: 'a.js', behaviors: ['follow', 'mine', 'thrower2'].map((name) => ({ name, about: 'of the game', script: 'b.js' })) });
    const folder = fakeFolder({ ...TOSS, 'games/g/game.json': json, 'games/g/a.js': '1;', 'games/g/b.js': '2;' });
    const { games } = await page(folder);
    const room = await setup({ gamesFolder: games });
    await room.call('behavior_save', { name: 'mine', about: 'my own', script: '0;' });
    const { behaviors } = jsonOf(await room.call('behavior_list'));
    expect(behaviors).toContainEqual({ name: 'thrower', about: 'throws rings', vars: { speed: 2 }, built_in: false, game: 'Ring toss' });
    expect(behaviors).toContainEqual({ name: 'mine', about: 'my own', vars: {}, built_in: false });
    expect(behaviors.find((b: { name: string }) => b.name === 'follow')).toMatchObject({ built_in: true });

    folder.write('games/toss/thrower.js', 'world.log("harder");');
    expect(jsonOf(await room.call('behavior_list', { name: 'thrower' })).behavior).toMatchObject({ script: 'world.log("harder");', game: 'Ring toss' });
    await room.call('rules_load', { name: 't', behavior: 'thrower', vars: { speed: 5 } });
    expect(room.ops.at(-1)).toMatchObject({ op: 'rules_load', args: { name: 't', script: 'world.log("harder");', vars: { speed: 5 } } });

    const refused = await room.call('behavior_remove', { name: 'thrower' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('Ring toss');
    room.dispose();
  });

  it('are offered to the friend, whose own agent gets them by name', async () => {
    const { games } = await page(fakeFolder(TOSS));
    const mine = memoryStorage();
    await createBehaviorStore(mine).save('wave', 'waves', '1;');
    const theirs = createBehaviorExchange({ connected: () => true, send: (m) => here.receive(m) }, async () => memoryStorage());
    const here = createBehaviorExchange({ connected: () => true, send: (m: WorldBehaviorsMessage) => theirs.receive(m), games }, async () => mine);
    const friendStore = createBehaviorStore(memoryStorage(), undefined, theirs);
    const listed = (await friendStore.list()).filter((b) => b.friend);
    expect(listed).toEqual([
      { name: 'thrower', about: 'throws rings', vars: { speed: 2 }, built_in: false, friend: true },
      { name: 'wave', about: 'waves', vars: {}, built_in: false, friend: true },
    ]);
    expect(await friendStore.get('thrower')).toMatchObject({ script: 'world.log("throw");', friend: true });
    // A saved one of the same name goes first for the friend, too.
    await createBehaviorStore(mine).save('thrower', 'mine', '9;');
    expect(await friendStore.get('thrower')).toMatchObject({ about: 'mine', script: '9;' });
    expect((await friendStore.list()).filter((b) => b.name === 'thrower')).toHaveLength(1);
  });

});

describe('a game with models, pictures or sounds as files', () => {
  // The start of a WAV file is all the reader looks at; the room checks the rest when the game starts.
  const WAV = new Uint8Array([...'RIFF\x24\x00\x00\x00WAVEfmt '].map((c) => c.charCodeAt(0)));
  const CHIME = {
    'games/chime/game.json': JSON.stringify({ title: 'Chime', script: 'main.js', assets: ['sounds/ding.wav'] }),
    'games/chime/main.js': 'world.log("ding");',
  };

  it('puts them into the room before its script starts, also without the bridge', async () => {
    const folder = fakeFolder(CHIME);
    folder.write('games/chime/sounds/ding.wav', WAV);
    const { games, storage } = await page(folder);
    expect(games.problems).toEqual([]);
    const { menu: list, sets, put } = menu(games);
    await list.toggle('chime');
    expect(put).toEqual([WAV]);
    expect(sets.get('chime')).toMatchObject({ script: 'world.log("ding");' });
    // The browser kept the file with the game.
    const later = await page(null, storage);
    const again = menu(later.games);
    await again.menu.toggle('chime');
    expect(again.put).toEqual([WAV]);
  });

  it('leaves out a game whose file is missing, is none the room takes, or is one of too many', async () => {
    const folder = fakeFolder({
      ...CHIME,
      'games/text/game.json': JSON.stringify({ title: 'Text', script: 'main.js', assets: ['notes.txt'] }),
      'games/text/main.js': '0;',
      'games/text/notes.txt': 'not a sound at all',
      'games/many/game.json': JSON.stringify({ title: 'Many', script: 'main.js', assets: Array.from({ length: 9 }, (_, i) => `${i}.wav`) }),
      'games/many/main.js': '0;',
      'games/out/game.json': JSON.stringify({ title: 'Out', script: 'main.js', assets: ['../chime/sounds/ding.wav'] }),
      'games/out/main.js': '0;',
    });
    const { games } = await page(folder);
    expect(names(games)).toEqual([]);
    expect([...games.problems].sort()).toEqual([
      'games/chime/game.json: sounds/ding.wav: not a file in the allowed folders',
      'games/many/game.json: assets must be a list of at most 8 files',
      'games/out/game.json: each of assets must name a file in the game\'s own folder, such as "main.js"',
      'games/text/game.json: notes.txt is not a model (.glb), a picture or a sound that the room takes',
    ]);
  });
});
