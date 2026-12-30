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
