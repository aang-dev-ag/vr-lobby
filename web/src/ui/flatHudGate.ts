/**
 * What main.ts holds back while nobody looks: writes to the flat page while the headset is on, which would make the
 * browser lay the page out in the middle of a frame, and refreshes of the wrist menu that nothing asked for.
 */
export function createFlatHudGate() {
  let inVR = false;
  /** The latest write of each thing, made when the headset comes off. */
  const pending = new Map<string, () => void>();

  const write = (key: string, apply: () => void): void => {
    if (inVR) pending.set(key, apply);
    else apply();
  };

  return {
    text(element: HTMLElement, text: string): void {
      write(`${element.id}:text`, () => {
        if (element.textContent !== text) element.textContent = text;
      });
    },
    toggle(element: HTMLElement, name: string, on: boolean): void {
      write(`${element.id}.${name}`, () => element.classList.toggle(name, on));
    },
    session(active: boolean): void {
      inVR = active;
      if (active) return;
      for (const apply of pending.values()) apply();
      pending.clear();
    },
  };
}

/** How often the wrist menu's snapshot is taken when nothing asked for it. */
const MENU_SYNC_MS = 250;

/** When the wrist menu is to be handed a new snapshot: at once when it opens or is pressed, else now and then. */
export function createMenuSyncGate() {
  let syncedMs = -Infinity;
  let side: string | null = null;
  let asked = false;
  return {
    /** Something was pressed: the next frame shows what came of it. */
    poke(): void {
      asked = true;
    },
    /** Call once a frame; `open`: the hand the menu is on; `pinned`: panels in the room show the snapshot too. */
    due(nowMs: number, open: string | null, pinned: boolean): boolean {
      const opened = open !== side;
      side = open;
      if ((open === null && !pinned) || (!opened && !asked && nowMs - syncedMs < MENU_SYNC_MS)) return false;
      syncedMs = nowMs;
      asked = false;
      return true;
    },
  };
}

/** What the page's Game Shelf button says. `games`: how many are on the shelf, null before they are known. */
export function gameShelfLabel(wanted: boolean, games: number | null, outdated: boolean, ready: boolean): string {
  if (!wanted) return 'Game Shelf';
  if (games !== null) return `Game Shelf: ${games} game${games === 1 ? '' : 's'}`;
  if (outdated) return 'Game Shelf: update helper';
  return ready ? 'Game Shelf: loading…' : 'Game Shelf: waiting for helper';
}

export interface ShelfState {
  wanted: boolean;
  helper: { shelfOutdated: boolean; state: string };
  games: ReadonlyArray<{ appId: number }> | null;
  theirs: ReadonlyArray<{ appId: number }> | null;
  problem: string | null;
  /** How many games wait for the player's tick. */
  undecided: () => number;
}

/** What the shelf is doing, and what the button that reads the games says. */
export function gameShelfText({ wanted, helper, games, theirs, problem, undecided }: ShelfState): { gamesLabel: string; gamesStatus: string } {
  if (!wanted) return { gamesLabel: 'Load my games', gamesStatus: 'Puts your VR games on the table' };
  const status = (): string => {
    if (helper.shelfOutdated) return 'Helper is too old: update it under All settings, Setup';
    if (helper.state !== 'ready' && !games) {
      return helper.state === 'connecting' ? 'Looking for the helper…' : 'Helper not running: start it on the page';
    }
    if (problem && !games?.length) return problem;
    if (!games) return 'Reading your Steam games…';
    // Nothing is offered without the player's tick, and the tick list is on the page.
    const waiting = undecided();
    if (waiting > 0) return `${waiting} waiting for your OK on the page`;
    if (games.length === 0) return 'No games to offer';
    const both = games.filter((g) => theirs?.some((r) => r.appId === g.appId)).length;
    return `${games.length} on the table` + (theirs ? `, ${both} you both have` : '');
  };
  return { gamesLabel: games ? 'Reload my games' : 'Load my games', gamesStatus: status() };
}
