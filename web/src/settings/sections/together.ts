/** The room the two share, what they do in it together, and what of one's own the other gets. */
import { BACKDROPS } from '../../scene/backdrops.ts';
import { SHARED_KINDS, setShares, shares, type SharedKind } from '../../store/sharing.ts';
import type { Setting } from '../registry.ts';

export interface TogetherAccess {
  /** The page's own control of this id, pressed or filled in as the player would. */
  el: (id: string) => HTMLElement;
  background: () => string;
  thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  setBackground: (id: string) => void;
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
  /** Opens the ideas repository; null without a bridge that reads it. */
  ideas: () => (() => void) | null;
}

/** Fills a field of the page as typing into it does. */
export function fill(el: HTMLElement, value: string): void {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event('change'));
}

const value = (el: HTMLElement): string => (el as HTMLInputElement).value;

const SHARED: Readonly<Record<SharedKind, string>> = { room: 'Room objects', placement: 'Where things stand', persona: 'Personas' };

export function togetherSettings(page: TogetherAccess): Setting[] {
  const at = (key: string, group: string, label: string, help?: string) => ({ key, section: 'together' as const, group, label, ...(help ? { help } : {}) });
  const ideas = page.ideas();
  return [
    { ...at('profile.name', 'You', 'Your name', 'What your friend and the agents call you'), kind: 'text', max: 32, get: () => value(page.el('display-name')), set: (name) => fill(page.el('display-name'), name) },
    {
      ...at('room.background', 'The room', 'Background', 'Changes for both of you'),
      kind: 'choice',
      options: () => BACKDROPS.map((b) => ({ value: b.id, name: b.name, look: { swatch: b.swatch, picture: page.thumbnails.get(b.id) } })),
      get: page.background,
      set: page.setBackground,
    },
    { ...at('room.game_table', 'Games', 'Game table', 'In the room for both of you'), quick: true, kind: 'toggle', get: page.gameTable, set: () => page.el('btn-game-table').click() },
    { ...at('games.load', 'Games', 'Read my games', page.shelfText().gamesStatus), kind: 'action', button: () => page.shelfText().gamesLabel, run: page.loadGames, confirm: () => 'It reads the games installed on your PC' },
    {
      ...at('games.shelf', 'Games', 'My games on the shelf', 'Read from this PC; you choose what your friend sees'),
      kind: 'toggle',
      get: page.shelf,
      set: (on) => (on ? page.loadGames() : page.el('btn-games').click()),
      confirm: (to) => (to === 'on' ? 'It reads the games installed on your PC' : null),
    },
    ...page.savedGames().flatMap(({ name, title, folder }): Setting[] => {
      const key = `games.saved.${name}`;
      const group = folder ? 'Games in your games folder' : 'Games your personas saved';
      const start: Setting = { ...at(key, group, title), kind: 'toggle', get: () => page.savedGames().some((g) => g.name === name && g.running), set: () => page.toggleSavedGame(name) };
      // A file is deleted where it is.
      if (folder) return [start];
      return [
        start,
        { ...at(`games.delete.${name}`, group, `Delete ${title}`), beside: key, kind: 'action', danger: true, button: () => 'Delete', run: () => page.deleteSavedGame(name) },
      ];
    }),
    ...(ideas ? [{ ...at('room.ideas', 'The room', 'Ideas', 'Read them together'), kind: 'action' as const, button: () => 'Open', run: ideas }] : []),
    ...SHARED_KINDS.map(
      (kind): Setting => ({
        ...at(`share.${kind}`, 'Shared with your friend', SHARED[kind], 'Combined with their copy when you meet'),
        kind: 'toggle',
        get: () => shares(kind),
        set: (on) => {
          setShares(kind, on);
          (page.el(`share-${kind}`) as HTMLInputElement).checked = on;
        },
      }),
    ),
  ];
}
