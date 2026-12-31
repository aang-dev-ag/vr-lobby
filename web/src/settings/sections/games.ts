/**
 * Assets: the table, the shelf of this player's own games, and what is kept for the room in folders: games,
 * art, experiments and those the players or their agents add (world/rules/assetFolders.ts).
 */
import { ASSET_FOLDER_CHARS, folderLabel, folderName } from '../../world/rules/assetFolders.ts';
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
  /** `in`: its folder of this tab. `folder`: it is files in the games folder on this player's computer. */
  savedGames(): ReadonlyArray<{ name: string; title: string; running: boolean; in: string; folder?: true }>;
  /** The folders of this tab, in their order. */
  assetFolders: () => readonly string[];
  fileSavedGame: (name: string, folder: string) => void;
  addAssetFolder: (folder: string) => void;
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
    ...saved(page),
    {
      ...at('games.new_folder', 'Folders', 'Add a folder', 'new create make subfolder directory category organize sort', 'Its name, such as "sculptures". Then put things into it'),
      kind: 'text',
      max: ASSET_FOLDER_CHARS,
      check: (value) => (folderName(value) === null ? 'a name is letters, digits, spaces, - and _' : null),
      get: () => '',
      set: page.addAssetFolder,
    },
  ];
}

/** What is kept, folder by folder: a switch that brings each into the room, its folder, and Delete. */
function saved(page: GamesAccess): Setting[] {
  const folders = page.assetFolders();
  /** One that is not among the folders comes last. */
  const place = (folder: string): number => (folders.includes(folder) ? folders.indexOf(folder) : folders.length);
  const options = () => page.assetFolders().map((value) => ({ value, name: folderLabel(value) }));
  const of = (name: string) => page.savedGames().find((g) => g.name === name);
  return [...page.savedGames()]
    .sort((a, b) => place(a.in) - place(b.in))
    .flatMap(({ name, title, in: folder, folder: files }): Setting[] => {
      const at = (key: string, label: string, keywords: string, help: string) => ({ key, section: 'games' as const, group: folderLabel(folder), label, keywords, help });
      const key = `games.saved.${name}`;
      // A game is run; a picture or a sculpture is shown.
      const verb = folder === 'games' ? 'Run' : 'Show';
      const start: Setting = {
        ...at(key, `${verb} ${title}`, 'game art experiment asset play start stop launch quit end saved recall bring back load open AI built created', files ? 'On: it is in the room. It is files in your games folder' : 'On: it is in the room'),
        kind: 'toggle',
        get: () => of(name)?.running === true,
        set: () => page.toggleSavedGame(name),
      };
      const filed: Setting = {
        ...at(`games.folder.${name}`, `Folder of ${title}`, 'move file organize sort category subfolder put into', 'Where it is kept on this tab'),
        kind: 'choice',
        options,
        get: () => of(name)?.in ?? folder,
        set: (to) => page.fileSavedGame(name, to),
      };
      // A file is deleted where it is.
      if (files) return [start, filed];
      return [start, { ...at(`games.delete.${name}`, `Delete ${title}`, 'game art remove erase', ''), beside: key, kind: 'action', danger: true, button: () => 'Delete', run: () => page.deleteSavedGame(name) }, filed];
    });
}
