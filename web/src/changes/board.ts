/**
 * The board of changes: what arrived with the page's updates, newest first. It stands at a fixed place in
 * the room, the same for both players, for them to walk up to. Each page draws its own, and marks what its
 * player has not yet said they read.
 */
import { browserKeys } from '../store/kept.ts';
import { Card, Label, List, Text, type UiElement } from '../ui/elements.ts';
import { StandingBoard } from '../ui/standingBoard.ts';
import type { Measure } from '../ui/text.ts';
import { Announcer, type AnnouncerOptions } from './announcer.ts';
import { BOARD_POSITION, BOARD_YAW_RAD } from './boardBounds.ts';
import { unseenChanges, type Change } from './log.ts';

declare const __CHANGES__: readonly Change[] | undefined;

const BUILD_CHANGES: readonly Change[] = typeof __CHANGES__ === 'undefined' ? [] : __CHANGES__;

export const SEEN_KEY = 'vr-lobby.changesSeen';

export interface BoardOptions {
  changes?: readonly Change[];
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Given, a live update that brings changes is also announced aloud. */
  announce?: AnnouncerOptions;
  /** Without a canvas (a test in Node) text is measured roughly. */
  measure?: Measure;
}

export class ChangeBoard extends StandingBoard {
  private readonly changes: readonly Change[];
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly announcer: Announcer | null;
  /** How many of the newest changes are marked as new. */
  private fresh: number;

  /** `updated`: this build took over from an older one, so it has something to announce. */
  constructor(updated: boolean, { changes = BUILD_CHANGES, storage = safeStorage(), announce, measure }: BoardOptions = {}) {
    super({ name: 'change-board', title: 'What’s new', position: BOARD_POSITION, yaw: BOARD_YAW_RAD, ...(measure ? { measure } : {}) });
    this.changes = changes;
    this.storage = storage;
    this.announcer = announce ? new Announcer(updated, changes[0], announce, storage) : null;
    const seen = this.seen;
    this.fresh = unseenChanges(changes, seen).length;
    // A first visit has no news: what is there now is where the news starts from.
    if (!seen) this.markRead();
    this.list();
  }

  private get seen(): string | null {
    try {
      return this.storage?.getItem(SEEN_KEY) || null;
    } catch {
      return null;
    }
  }

  private markRead(): void {
    this.fresh = 0;
    const newest = this.changes[0];
    if (!newest) return;
    try {
      this.storage?.setItem(SEEN_KEY, newest.id);
    } catch {
      // Private browsing: the board will say "new" again next time.
    }
  }

  private list(): void {
    const entries = this.changes.map((change, i) => entry(change, i < this.fresh));
    const press = (): void => {
      this.markRead();
      this.list();
    };
    this.show(entries.length > 0 ? [List(entries)] : [Text('This build does not say what changed.', 'muted')], [
      { label: 'Mark read', ...(this.fresh > 0 ? { press } : {}) },
    ]);
  }

  /** Once a frame. `ready`: the player is where they will hear and see an announcement. */
  announce(ready: boolean, nowMs: number): void {
    this.announcer?.update(ready, nowMs);
  }
}

function entry(change: Change, fresh: boolean): UiElement {
  const when = new Date(change.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return Card('', [
    Text(change.title, fresh ? 'good' : 'plain'),
    ...(change.tryIt ? [Text(`Try: ${change.tryIt}`, 'accent')] : []),
    Label(`${fresh ? 'New · ' : ''}${change.who} · ${when}`),
  ]);
}

/** `localStorage`, which a browser may refuse even to name. */
function safeStorage(): Storage | null {
  try {
    return browserKeys as Storage;
  } catch {
    return null;
  }
}
