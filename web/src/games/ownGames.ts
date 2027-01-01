/**
 * The games of this PC and which of them the player offers. What the helper lists stays here; only games the player
 * has approved are ever sent on (`offered`). Free of the DOM and the network.
 */
import type { FromHelperOf } from '../screen/helperMessages.ts';
import { carryOverChoices, isProgramId, parseChoices, sanitizeGames, serializeChoices, splitByChoice, type GameEntry } from './library.ts';

const WANTED_KEY = 'vr-lobby.gameShelf';
const CHOICES_KEY = 'vr-lobby.gameShelfChoices2';
/** Answers from when a friend only saw games both players had (see `carryOverChoices`). */
const OLD_CHOICES_KEY = 'vr-lobby.gameShelfChoices';

export interface OwnGamesStorage {
  /** '' when nothing is kept under it. */
  read(key: string): string;
  write(key: string, value: string): void;
}

export type OwnGames = ReturnType<typeof createOwnGames>;

export function createOwnGames(storage: OwnGamesStorage, handed: { wanted: boolean; local: GameEntry[] | null } | undefined) {
  /** The player asked for their games on the desk; remembered between visits. */
  let wanted = handed?.wanted ?? storage.read(WANTED_KEY) === '1';
  /** Installed VR games that are not hidden in Steam. */
  let steamGames: GameEntry[] = [];
  /** Programs the player added on this PC. */
  let programs: GameEntry[] = [];
  /** What this PC could put on the shelf: `programs` and `steamGames`. */
  let candidates: GameEntry[] | null = null;
  let hiddenCount = 0;
  /** Why the helper's last answer could not be used, if it could not. */
  let problem: string | null = null;
  /** The player's yes or no per game, remembered in this browser. */
  const saved = storage.read(CHOICES_KEY);
  const choices = saved ? parseChoices(saved) : carryOverChoices(parseChoices(storage.read(OLD_CHOICES_KEY)));
  let offered: GameEntry[] | null = saved ? (handed?.local ?? null) : null;

  const remember = (answers: Iterable<readonly [appId: number, yes: boolean]>): void => {
    for (const [appId, yes] of answers) choices.set(appId, yes);
    storage.write(CHOICES_KEY, serializeChoices(choices));
  };
  const readPrograms = (raw: unknown): void => {
    programs = sanitizeGames(raw).filter((g) => isProgramId(g.appId));
  };
  const collect = (): void => {
    candidates = sanitizeGames([...programs, ...steamGames]);
  };

  return {
    get wanted() {
      return wanted;
    },
    get candidates(): readonly GameEntry[] | null {
      return candidates;
    },
    get hiddenCount() {
      return hiddenCount;
    },
    get problem() {
      return problem;
    },
    /** The approved games, the only ones the friend's side ever receives. null: not loaded. */
    get offered(): GameEntry[] | null {
      return offered;
    },
    /** How many games wait for the player's answer. */
    get undecided(): number {
      return candidates ? splitByChoice(candidates, choices).undecided.length : 0;
    },
    /** The player's answer for a game; undefined before there is one. */
    choice: (appId: number): boolean | undefined => choices.get(appId),

    switchOn(): void {
      wanted = true;
      problem = null;
      storage.write(WANTED_KEY, '1');
    },
    switchOff(): void {
      wanted = false;
      storage.write(WANTED_KEY, '0');
      offered = null;
      candidates = null;
    },

    /** The helper's list. False when nothing of it can be offered: which games are hidden in Steam is not known. */
    takeLibrary(msg: FromHelperOf<'library'>): boolean {
      readPrograms(msg.programs);
      const steamOk = msg.steam && msg.problem !== 'hidden';
      steamGames = steamOk ? sanitizeGames(msg.games).filter((g) => !isProgramId(g.appId)) : [];
      hiddenCount = msg.hidden;
      problem = steamOk ? null : msg.steam ? 'Could not check your hidden games' : 'Steam was not found on this PC';
      if (!steamOk && programs.length === 0) {
        candidates = null;
        offered = null;
        return false;
      }
      collect();
      return true;
    },
    /** The programs after a change; gives the one that was just added. */
    takePrograms(msg: FromHelperOf<'programs'>): GameEntry | undefined {
      readPrograms(msg.programs);
      const added = programs.find((g) => g.appId === msg.added);
      // Picking it was the player's yes.
      if (added) remember([[added.appId, true]]);
      collect();
      return added;
    },
    remember,
    /** Offers what the player has said yes to. Games they have not answered for are held back. */
    offer(): void {
      if (candidates) offered = splitByChoice(candidates, choices).approved;
    },
  };
}
