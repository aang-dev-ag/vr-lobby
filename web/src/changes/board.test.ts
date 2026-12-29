import { Raycaster, Vector3 } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { BOARD_POSITION, ChangeBoard, SEEN_KEY } from './board.ts';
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

function store(seen?: string) {
  const items = new Map(seen ? [[SEEN_KEY, seen]] : []);
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

/** A ray from a step in front of the board at a place on it, in its pixels of 1024. */
function ray(board: ChangeBoard, x: number, y: number) {
  const sheet = board.group.children.at(-1)!;
  sheet.updateWorldMatrix(true, false);
  const at = sheet.localToWorld(new Vector3((x / 1024 - 0.5) * 0.9, (0.5 - y / 1024) * 0.9, 0));
  const from = sheet.localToWorld(new Vector3((x / 1024 - 0.5) * 0.9, (0.5 - y / 1024) * 0.9, 1));
  return [from, at.sub(from).normalize()] as const;
}

describe('the board of changes', () => {
  it('stands in the room from the start, and meets a ray that points at it', () => {
    const board = new ChangeBoard(false, { changes, storage: store() });
    expect(board.group.visible).toBe(true);
    expect(board.group.position.toArray()).toEqual([BOARD_POSITION[0], 0, BOARD_POSITION[2]]);
    expect(board.intersect(...ray(board, 512, 512))).toBeCloseTo(1, 5);
    expect(board.intersect(...ray(board, 1200, 512))).toBeNull();
  });

  it('is solid from behind, and takes no pointing there', () => {
    const board = new ChangeBoard(false, { changes, storage: store() });
    board.group.updateMatrixWorld(true);
    const [from, towards] = ray(board, 512, 512);
    const behind = from.clone().addScaledVector(towards, 2);
    const back = towards.clone().negate();
    expect(new Raycaster(behind, back).intersectObject(board.group)).not.toHaveLength(0);
    expect(board.intersect(behind, back)).toBeNull();
  });

  it('remembers where the news starts on a first visit', () => {
    const storage = store();
    new ChangeBoard(false, { changes, storage });
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
  });

  it('keeps changes marked as new until the player says they read them', () => {
    const storage = store('c1');
    const board = new ChangeBoard(true, { changes, storage });
    expect(storage.getItem(SEEN_KEY)).toBe('c1');
    board.aim(...ray(board, 850, 940));
    expect(board.press()).toBe(true);
    expect(storage.getItem(SEEN_KEY)).toBe('c2');
    board.aim(...ray(board, 850, 940));
    expect(board.press()).toBe(false);
  });
});
