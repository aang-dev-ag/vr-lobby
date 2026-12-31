import { describe, expect, it, vi } from 'vitest';
import { refusal } from '../registry.ts';
import { gameSettings, type GamesAccess } from './games.ts';

function games(list: ReturnType<GamesAccess['savedGames']>, folders = ['games', 'art', 'experiments']) {
  const toggle = vi.fn();
  const file = vi.fn();
  const add = vi.fn();
  const page = {
    shelfText: () => ({ gamesLabel: '', gamesStatus: '' }),
    savedGames: () => list,
    assetFolders: () => folders,
    toggleSavedGame: toggle,
    deleteSavedGame: vi.fn(),
    fileSavedGame: file,
    addAssetFolder: add,
  } as unknown as GamesAccess;
  return { toggle, file, add, settings: gameSettings(page).filter((s) => /^games\.(saved|delete|folder|new_folder)/.test(s.key)) };
}

describe('the Assets tab', () => {
  it('has a switch for each thing, and Delete only where the browser keeps it', () => {
    const { toggle, settings } = games([
      { name: 'golf', title: 'Golf', running: false, in: 'games' },
      { name: 'toss', title: 'Ring toss', running: true, in: 'games', folder: true },
    ]);
    expect(settings.map((s) => s.key)).toEqual(['games.saved.golf', 'games.delete.golf', 'games.folder.golf', 'games.saved.toss', 'games.folder.toss', 'games.new_folder']);
    const toss = settings[3]!;
    if (toss.kind !== 'toggle') throw new Error('expected a switch');
    expect([toss.label, toss.group, toss.get()]).toEqual(['Run Ring toss', 'Games', true]);
    toss.set(false);
    expect(toggle).toHaveBeenCalledWith('toss');
  });

  it('groups them by folder, in the order of the folders, and moves one with its choice', () => {
    const { file, settings } = games(
      [
        { name: 'clay', title: 'Clay head', running: false, in: 'sculptures' },
        { name: 'sunset', title: 'Art: Sunset Drive', running: false, in: 'art' },
        { name: 'golf', title: 'Golf', running: false, in: 'games' },
      ],
      ['games', 'art', 'experiments', 'sculptures'],
    );
    const starts = settings.filter((s) => s.key.startsWith('games.saved.'));
    expect(starts.map((s) => [s.group, s.label])).toEqual([
      ['Games', 'Run Golf'],
      ['Art', 'Show Art: Sunset Drive'],
      ['Sculptures', 'Show Clay head'],
    ]);
    const filed = settings.find((s) => s.key === 'games.folder.sunset')!;
    if (filed.kind !== 'choice') throw new Error('expected a choice');
    expect([filed.get(), filed.options().map((o) => o.name)]).toEqual(['art', ['Games', 'Art', 'Experiments', 'Sculptures']]);
    expect(refusal(filed, 'nowhere')).not.toBeNull();
    filed.set('experiments');
    expect(file).toHaveBeenCalledWith('sunset', 'experiments');
  });

  it('adds a folder by its name, and says what a name is', () => {
    const { add, settings } = games([]);
    const folder = settings.at(-1)!;
    if (folder.kind !== 'text') throw new Error('expected a text');
    expect(refusal(folder, 'a/b')).toContain('letters');
    expect(refusal(folder, 'Sculptures')).toBeNull();
    folder.set('Sculptures');
    expect(add).toHaveBeenCalledWith('Sculptures');
  });

  it('has a sub-tab for every folder, also an empty one, with the table and shelf on that of the games', () => {
    const page = {
      shelfText: () => ({ gamesLabel: '', gamesStatus: '' }),
      savedGames: () => [{ name: 'golf', title: 'Golf', running: false, in: 'games' }],
      assetFolders: () => ['games', 'art', 'experiments', 'clay heads'],
    } as unknown as GamesAccess;
    const all = gameSettings(page);
    expect([...new Set(all.flatMap((s) => (s.sub === undefined ? [] : [s.sub])))]).toEqual(['Games', 'Art', 'Experiments', 'Clay heads']);
    expect(all.filter((s) => s.sub === 'Games' && !s.hidden).map((s) => s.key)).toEqual(['room.game_table', 'games.load', 'games.shelf', 'games.saved.golf', 'games.delete.golf']);
    expect(all.filter((s) => s.sub === 'Clay heads').map((s) => [s.key, s.label])).toEqual([
      ['games.empty.clay_heads', 'Nothing in Clay heads yet'],
      ['games.move_to.clay_heads', 'Move into Clay heads'],
    ]);
    // On every sub-tab.
    expect(all.find((s) => s.key === 'games.new_folder')!.sub).toBeUndefined();
    // Where a thing is kept is said by its sub-tab; the choice of each thing is for agents.
    expect(all.find((s) => s.key === 'games.folder.golf')!.hidden).toBe(true);
  });

  it('moves a thing into a folder from that folder’s sub-tab', () => {
    const { file, settings } = games([
      { name: 'golf', title: 'Golf', running: false, in: 'games' },
      { name: 'sunset', title: 'Sunset Drive', running: false, in: 'art' },
    ]);
    expect(settings.map((s) => s.key)).not.toContain('games.move_to.games');
    const all = gameSettings({ shelfText: () => ({ gamesLabel: '', gamesStatus: '' }), savedGames: () => [{ name: 'golf', title: 'Golf', running: false, in: 'games' }, { name: 'sunset', title: 'Sunset Drive', running: false, in: 'art' }], assetFolders: () => ['games', 'art'], fileSavedGame: file } as unknown as GamesAccess);
    const move = all.find((s) => s.key === 'games.move_to.art')!;
    if (move.kind !== 'choice') throw new Error('expected a choice');
    expect(move.options()).toEqual([{ value: 'golf', name: 'Golf' }]);
    move.set('golf');
    expect(file).toHaveBeenCalledWith('golf', 'art');
  });
});
