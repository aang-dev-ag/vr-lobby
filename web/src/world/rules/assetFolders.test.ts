import { describe, expect, it } from 'vitest';
import { ASSET_FOLDERS_KEY, ASSET_FOLDERS_MAX, createAssetFolders, folderByTitle, folderLabel, folderName } from './assetFolders.ts';

function setup(stored?: string) {
  const kept = new Map<string, string>(stored === undefined ? [] : [[ASSET_FOLDERS_KEY, stored]]);
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
  return { folders: createAssetFolders(storage), kept };
}

describe('the folders of the Assets tab', () => {
  it('takes a name as a player says it, and refuses what is none', () => {
    expect(folderName('  Physics   Toys ')).toBe('physics toys');
    expect(folderLabel('physics toys')).toBe('Physics toys');
    for (const bad of ['', ' ', 'a/b', '../up', '-x', 'x'.repeat(25), 7, undefined]) expect(folderName(bad), String(bad)).toBeNull();
  });

  it('reads the folder off a title that names one before a colon', () => {
    const all = ['games', 'art', 'experiments'];
    expect(folderByTitle('Art: Sunset Drive', all)).toBe('art');
    expect(folderByTitle('Experiment: low gravity', all)).toBe('experiments');
    expect(folderByTitle('Ring toss', all)).toBeNull();
    expect(folderByTitle('Tennis: doubles', all)).toBeNull();
    expect(folderByTitle(': odd', all)).toBeNull();
  });

  it('has games, art and experiments from the start, and everything in games unless its title or file says otherwise', () => {
    const { folders, kept } = setup();
    expect(folders.list()).toEqual(['games', 'art', 'experiments']);
    expect(folders.of({ name: 'golf', title: 'Golf' })).toBe('games');
    expect(folders.of({ name: 'sunset', title: 'Art: Sunset Drive' })).toBe('art');
    expect(folders.of({ name: 'mural', title: 'Mural', in: 'art' })).toBe('art');
    expect(kept.size).toBe(0);
  });

  it('keeps where a thing was put, over its title, through a reload', () => {
    const first = setup();
    expect(first.folders.file('sunset', ' Games ')).toBe('games');
    expect(first.folders.file('golf', 'Keepers')).toBe('keepers');
    const next = setup(first.kept.get(ASSET_FOLDERS_KEY));
    expect(next.folders.of({ name: 'sunset', title: 'Art: Sunset Drive' })).toBe('games');
    expect(next.folders.of({ name: 'golf', title: 'Golf' })).toBe('keepers');
    expect(next.folders.list()).toEqual(['games', 'art', 'experiments', 'keepers']);
    next.folders.forget('golf');
    expect(next.folders.of({ name: 'golf', title: 'Golf' })).toBe('games');
    // The folder was made for it, and stays.
    expect(next.folders.list()).toContain('keepers');
  });

  it('has room for a few folders, and says which there are when it is full', () => {
    const { folders } = setup();
    for (let i = 3; i < ASSET_FOLDERS_MAX; i++) folders.add(`more ${i}`);
    expect(folders.list()).toHaveLength(ASSET_FOLDERS_MAX);
    expect(() => folders.add('one too many')).toThrow(/games, art, experiments/);
    expect(folders.add('art')).toBe('art');
    expect(() => folders.add('a/b')).toThrow(/name/);
  });

  it('starts over with what is always there when what is stored cannot be read', () => {
    expect(setup('not json').folders.list()).toEqual(['games', 'art', 'experiments']);
    expect(setup('{"folders":["x/y","Clay"],"filed":{"a":7,"b":"clay"}}').folders.list()).toEqual(['games', 'art', 'experiments', 'clay']);
  });
});
