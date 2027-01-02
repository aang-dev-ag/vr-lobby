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
  // The table and the shelf are of the games: they are on that sub-tab. Adding a folder is on all of them.
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key, section: 'games' as const, group, ...(group === 'Folders' ? {} : { sub: folderLabel('games') }), label, keywords, ...(help ? { help } : {}) });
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

/**
 * What is kept, a sub-tab for each folder: a switch that brings each thing into the room, with Delete, and a
 * choice that moves a thing from another folder into this one.
 */
function saved(page: GamesAccess): Setting[] {
  const things = page.savedGames();
  const of = (name: string) => page.savedGames().find((g) => g.name === name);
  // One that only a thing names is a folder too.
  const folders = [...new Set([...page.assetFolders(), ...things.map((g) => g.in)])];
  return folders.flatMap((folder): Setting[] => {
    const tab = folderLabel(folder);
    const at = (key: string, label: string, keywords: string, help: string) => ({ key, section: 'games' as const, group: tab, sub: tab, label, keywords, help });
    // A game is run; a picture or a sculpture is shown.
    const verb = folder === 'games' ? 'Run' : 'Show';
    const here = things.filter((g) => g.in === folder);
    const rows = here.flatMap(({ name, title, folder: files }): Setting[] => {
      const key = `games.saved.${name}`;
      const start: Setting = {
        ...at(key, `${verb} ${title}`, 'game art experiment asset play start stop launch quit end saved recall bring back load open AI built created', files ? 'On: it is in the room. It is files in your games folder' : 'On: it is in the room'),
        kind: 'toggle',
        get: () => of(name)?.running === true,
        says: () => (of(name)?.running ? 'Running' : 'Press to start'),
        set: () => page.toggleSavedGame(name),
      };
      // For agents, which name a thing: the player moves one with the choice of the folder it goes to.
      const filed: Setting = {
        ...at(`games.folder.${name}`, `Folder of ${title}`, '', 'Where it is kept on this tab'),
        hidden: true,
        kind: 'choice',
        options: () => page.assetFolders().map((value) => ({ value, name: folderLabel(value) })),
        get: () => of(name)?.in ?? folder,
        set: (to) => page.fileSavedGame(name, to),
      };
      // A file is deleted where it is.
      if (files) return [start, filed];
      return [start, { ...at(`games.delete.${name}`, `Delete ${title}`, 'game art remove erase', ''), beside: key, kind: 'action', danger: true, button: () => 'Delete', run: () => page.deleteSavedGame(name) }, filed];
    });
    const id = folder.replaceAll(' ', '_');
    const empty: Setting[] = here.length > 0 ? [] : [{ ...at(`games.empty.${id}`, `Nothing in ${tab} yet`, 'empty none', ''), kind: 'info', get: () => 'Ask a persona to save something here, or move something in' }];
    const others = (): Array<{ value: string; name: string }> => page.savedGames().filter((g) => g.in !== folder).map((g) => ({ value: g.name, name: g.title }));
    const move: Setting[] =
      others().length === 0
        ? []
        : [{ ...at(`games.move_to.${id}`, `Move into ${tab}`, 'move file organize sort put bring folder', 'Press what is to be kept here'), kind: 'choice', options: others, get: () => '', set: (name) => page.fileSavedGame(name, folder) }];
    return [...rows, ...empty, ...move];
  });
}
