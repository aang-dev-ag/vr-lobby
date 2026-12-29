import { Vector3 } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ChangeBoard, SEEN_KEY } from './board.ts';
import type { Change } from './log.ts';

// Enough of a canvas for the board: nothing is drawn here.
beforeAll(() => {
  const ctx = new Proxy({ measureText: (s: string) => ({ width: s.length * 16 }) } as Record<string, unknown>, {
    get: (target, name) => target[name as string] ?? (() => undefined),
    set: () => true,
  });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) });
});

const changes: Change[] = [2, 1].map((n) => ({ id: `c${n}`, at: '2026-12-29T00:00:00Z', who: 'Sam', title: `Change ${n}`, tryIt: '' }));
const pose = () => ({ pos: new Vector3(0, 1.6, 0), forward: new Vector3(0, 0, -1) });

function store(seen?: string) {
  const items = new Map(seen ? [[SEEN_KEY, seen]] : []);
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

describe('the board of changes', () => {
  it('stays closed on a first visit and remembers where the news starts', () => {
    const storage = store();
    const board = new ChangeBoard(false, pose, { changes, storage });
    board.update(true, true, 0);
    expect(board.visible).toBe(false);
    expect(board.unread).toBe(false);
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
  });

  it('opens by itself for news once the player is in VR, and only until it is closed', () => {
    const storage = store('c1');
    const board = new ChangeBoard(false, pose, { changes, storage });
    expect(board.unread).toBe(true);
    board.update(false, false, 0);
    expect(board.visible).toBe(false);
    board.update(true, true, 0);
    expect(board.visible).toBe(true);
    board.hide();
    board.update(true, true, 0);
    expect(board.visible).toBe(false);
    expect(board.unread).toBe(false);
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
  });

  it('opens after a live update for a player with nothing remembered', () => {
    const board = new ChangeBoard(true, pose, { changes, storage: store() });
    board.update(true, true, 0);
    expect(board.visible).toBe(true);
  });

  it('is met by a ray only while it is open', () => {
    const board = new ChangeBoard(false, pose, { changes, storage: store('c2') });
    const { pos } = pose();
    const at = () => board.intersect(pos, board.group.children[0].position.clone().sub(pos).normalize());
    board.show();
    expect(at()).toBeCloseTo(1.3, 1);
    board.hide();
    expect(at()).toBeNull();
  });
});
