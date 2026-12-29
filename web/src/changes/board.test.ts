import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { roughMeasure } from '../ui/fonts.ts';
import { BOARD_M } from '../ui/theme.ts';
import { ChangeBoard, SEEN_KEY } from './board.ts';
import { BOARD_POSITION } from './boardBounds.ts';
import type { Change } from './log.ts';

/** What was last drawn. */
const drawn: string[] = [];

// Enough of a canvas for the board: only its words are kept.
beforeAll(() => {
  const ctx = new Proxy(
    { clearRect: () => (drawn.length = 0), fillText: (s: string) => drawn.push(s) } as Record<string, unknown>,
    { get: (target, name) => target[name as string] ?? (() => undefined), set: () => true },
  );
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) });
});

const changes: Change[] = [2, 1].map((n) => ({ id: `c${n}`, at: '2026-12-29T00:00:00Z', who: 'Sam', title: `Change ${n}`, tryIt: `look at ${n}` }));

function store(seen?: string) {
  const items = new Map(seen ? [[SEEN_KEY, seen]] : []);
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

const make = (storage = store(), list = changes) => new ChangeBoard(false, { changes: list, storage, measure: roughMeasure });

/** Presses the fourth button of the footer, from a step in front of the board. */
function markRead(board: ChangeBoard): void {
  const x = (875 / 1024 - 0.5) * BOARD_M.width;
  const y = BOARD_POSITION[1] + (0.5 - 1070 / 1152) * BOARD_M.height;
  board.group.updateWorldMatrix(true, false);
  const at = board.group.localToWorld(new Vector3(x, y, 0));
  const from = board.group.localToWorld(new Vector3(x, y, 1));
  board.aim(from, at.sub(from).normalize());
  board.press();
  board.release();
}

const words = (board: ChangeBoard): string => {
  board.update();
  return drawn.join('\n');
};

describe('the board of changes', () => {
  it('lists the changes with what to try and who they are from', () => {
    const text = words(make());
    expect(text).toContain('What’s new');
    expect(text).toContain('Change 2');
    expect(text).toContain('Try: look at 1');
    expect(text).toContain('Sam · ');
    expect(text).not.toContain('New · ');
  });

  it('remembers where the news starts on a first visit', () => {
    const storage = store();
    make(storage);
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
  });

  it('keeps changes marked as new until the player says they read them', () => {
    const storage = store('c1');
    const board = make(storage);
    expect(words(board).match(/New · /g)).toHaveLength(1);
    expect(storage.getItem(SEEN_KEY)).toBe('c1');
    markRead(board);
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
    expect(words(board)).not.toContain('New · ');
  });

  it('says so when a build carries no changes', () => {
    expect(words(make(store(), []))).toContain('This build does not say what changed.');
  });
});
