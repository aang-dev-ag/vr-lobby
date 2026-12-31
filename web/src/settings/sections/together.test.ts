import { describe, expect, it, vi } from 'vitest';
import { togetherSettings, type TogetherAccess } from './together.ts';

function games(list: ReturnType<TogetherAccess['savedGames']>) {
  const toggle = vi.fn();
  const page = {
    ideas: () => null,
    shelfText: () => ({ gamesLabel: '', gamesStatus: '' }),
    savedGames: () => list,
    toggleSavedGame: toggle,
    deleteSavedGame: vi.fn(),
  } as unknown as TogetherAccess;
  return { toggle, settings: togetherSettings(page).filter((s) => /^games\.(saved|delete)\./.test(s.key)) };
}

describe('the games in the menu', () => {
  it('have a switch each, and Delete only where the browser keeps them', () => {
    const { toggle, settings } = games([
      { name: 'golf', title: 'Golf', running: false },
      { name: 'toss', title: 'Ring toss', running: true, folder: true },
    ]);
    expect(settings.map((s) => s.key)).toEqual(['games.saved.golf', 'games.delete.golf', 'games.saved.toss']);
    const toss = settings[2]!;
    if (toss.kind !== 'toggle') throw new Error('expected a switch');
    expect([toss.label, toss.group, toss.get()]).toEqual(['Ring toss', 'Games in your games folder', true]);
    toss.set(false);
    expect(toggle).toHaveBeenCalledWith('toss');
  });
});
