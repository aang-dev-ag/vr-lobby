/** Games: the table, the shelf of this player's own games, and the games kept for the room. */
import type { Setting } from '../registry.ts';

export interface GamesAccess {
  /** The page's own control of this id, pressed as the player would. */
  el: (id: string) => HTMLElement;
  gameTable: () => boolean;
  /** The player's games are on the shelf. */
  shelf: () => boolean;
  loadGames: () => void;
  /** What the shelf does now, and what its button would say. */
  shelfText: () => { gamesLabel: string; gamesStatus: string };
  /** `folder`: it is files in the games folder on this player's computer. */
  savedGames(): ReadonlyArray<{ name: string; title: string; running: boolean; folder?: true }>;
  /** Looks into the games folder for new ones, unless it did a moment ago. */
  lookForGames: () => void;
  toggleSavedGame: (name: string) => void;
  deleteSavedGame: (name: string) => void;
}

export function gameSettings(page: GamesAccess): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key, section: 'games' as const, group, label, keywords, ...(help ? { help } : {}) });
  return [
    { ...at('room.game_table', 'Table and shelf', 'Game table', 'games board desk play cards chess', 'A table in the room for both of you'), quick: true, kind: 'toggle', get: page.gameTable, set: () => page.el('btn-game-table').click() },
    { ...at('games.load', 'Table and shelf', 'Find games on your PC', 'read scan rescan refresh installed load library steam show missing appear', page.shelfText().gamesStatus), kind: 'action', button: () => page.shelfText().gamesLabel, run: page.loadGames, confirm: () => 'It reads the games installed on your PC' },
    {
      ...at('games.shelf', 'Table and shelf', 'Your games on the shelf', 'library steam installed pc show hide list', 'Which of them your friend sees is chosen on the page, outside VR'),
      kind: 'toggle',
      get: page.shelf,
      set: (on) => (on ? page.loadGames() : page.el('btn-games').click()),
      confirm: (to) => (to === 'on' ? 'It reads the games installed on your PC' : null),
    },
    ...page.savedGames().flatMap(({ name, title, folder }): Setting[] => {
      const key = `games.saved.${name}`;
      const group = folder ? 'Games in your games folder' : 'Games your personas made';
      const start: Setting = { ...at(key, group, `Run ${title}`, 'game play start stop launch quit end saved AI built created', 'On: it is running in the room'), kind: 'toggle', get: () => page.savedGames().some((g) => g.name === name && g.running), set: () => page.toggleSavedGame(name) };
      // A file is deleted where it is.
      if (folder) return [start];
      return [
        start,
        { ...at(`games.delete.${name}`, group, `Delete ${title}`, 'game remove erase'), beside: key, kind: 'action', danger: true, button: () => 'Delete', run: () => page.deleteSavedGame(name) },
      ];
    }),
  ];
}
