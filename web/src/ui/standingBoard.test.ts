import { Box3, Raycaster, Vector3 } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SUMMARY_BOARD_BOUNDS, SUMMARY_BOARD_POSITION, SUMMARY_BOARD_YAW_RAD, SUMMARY_PLACEMENT_KEY } from '../changes/boardBounds.ts';
import { createSummaryBoard, SUMMARY_TITLE } from '../changes/summaryBoard.ts';
import { Arranger } from '../place/arranger.ts';
import { furniture } from '../place/movables.ts';
import { PlacementBook } from '../place/placements.ts';
import { isControlMessage } from '../protocol/controlMessages.ts';
import { roughMeasure } from './fonts.ts';
import type { StandingBoard } from './standingBoard.ts';
import { BOARD_M } from './theme.ts';

/** What was last drawn. */
const drawn: string[] = [];

beforeAll(() => {
  const ctx = new Proxy(
    {
      measureText: (s: string) => ({ width: s.length * 16 }),
      clearRect: () => (drawn.length = 0),
      fillText: (s: string) => drawn.push(s),
    } as Record<string, unknown>,
    { get: (target, name) => target[name as string] ?? (() => undefined), set: () => true },
  );
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) });
});

/** The footer's three buttons, by their middles on the 1024 × 1152 face. */
const UP = [189, 1070] as const;
const DOWN = [512, 1070] as const;
const TOP = [835, 1070] as const;

/** A ray from 1 m in front of the board aimed at pixel `(x, y)` of its face. */
function ray(board: StandingBoard, x: number, y: number) {
  const lx = (x / 1024 - 0.5) * BOARD_M.width;
  const ly = SUMMARY_BOARD_POSITION[1] + (0.5 - y / 1152) * BOARD_M.height;
  board.group.updateWorldMatrix(true, false);
  const at = board.group.localToWorld(new Vector3(lx, ly, 0));
  const from = board.group.localToWorld(new Vector3(lx, ly, 1));
  return [from, at.sub(from).normalize()] as const;
}

function press(board: StandingBoard, [x, y]: readonly [number, number]): void {
  board.aim(...ray(board, x, y));
  board.press();
  board.release();
}

describe('a standing board', () => {
  it('stands at its place on the floor, and meets only a ray at its front', () => {
    const board = createSummaryBoard(roughMeasure);
    expect(board.group.name).toBe('summary-board');
    expect(board.group.position.toArray()).toEqual([SUMMARY_BOARD_POSITION[0], 0, SUMMARY_BOARD_POSITION[2]]);
    expect(board.group.rotation.y).toBeCloseTo(SUMMARY_BOARD_YAW_RAD, 5);
    expect(board.intersect(...ray(board, 512, 576))).toBeCloseTo(1, 4);
    expect(board.intersect(...ray(board, 1200, 576))).toBeNull();
    const size = new Box3().setFromObject(board.group).getSize(new Vector3());
    expect(size.y).toBeCloseTo(SUMMARY_BOARD_BOUNDS.height, 3);
  });

  it('is solid from behind, and takes no pointing there', () => {
    const board = createSummaryBoard(roughMeasure);
    board.group.updateMatrixWorld(true);
    const [from, towards] = ray(board, 512, 576);
    const behind = from.clone().addScaledVector(towards, 2);
    const back = towards.clone().negate();
    expect(new Raycaster(behind, back).intersectObject(board.group)).not.toHaveLength(0);
    expect(board.intersect(behind, back)).toBeNull();
  });

  it('says its title and which page shows', () => {
    const board = createSummaryBoard(roughMeasure);
    board.update();
    expect(drawn).toContain(SUMMARY_TITLE);
    expect(drawn.some((s) => /^1 \/ \d+$/.test(s))).toBe(true);
  });

  it('scrolls by the stick, within its content', () => {
    const board = createSummaryBoard(roughMeasure);
    expect(board.maxScroll).toBeGreaterThan(0);
    board.scroll(-200);
    expect(board.scrollTop).toBe(0);
    board.scroll(250);
    expect(board.scrollTop).toBe(250);
    board.scroll(board.maxScroll + 5000);
    expect(board.scrollTop).toBe(board.maxScroll);
  });

  it('goes down, up and to the top by its buttons, which answer only where there is somewhere to go', () => {
    const board = createSummaryBoard(roughMeasure);
    press(board, UP);
    press(board, TOP);
    expect(board.scrollTop).toBe(0);

    press(board, DOWN);
    const once = board.scrollTop;
    expect(once).toBeGreaterThan(0);
    press(board, DOWN);
    expect(board.scrollTop).toBeGreaterThan(once);
    press(board, UP);
    expect(board.scrollTop).toBe(once);
    press(board, TOP);
    expect(board.scrollTop).toBe(0);
  });

  it('scrolls when its content or its scrollbar is pulled', () => {
    const board = createSummaryBoard(roughMeasure);
    board.aim(...ray(board, 480, 600));
    expect(board.press()).toBe(true);
    board.aim(...ray(board, 480, 350));
    expect(board.scrollTop).toBeCloseTo(250, 0);
    board.release();
    board.aim(...ray(board, 480, 200));
    expect(board.scrollTop).toBeCloseTo(250, 0);

    board.aim(...ray(board, 1008, 600));
    expect(board.press()).toBe(true);
    board.aim(...ray(board, 1008, 1100));
    expect(board.scrollTop).toBeCloseTo(board.maxScroll, 0);
    board.release();
  });

  it('paints only when what it shows changes', () => {
    const board = createSummaryBoard(roughMeasure);
    board.update();
    drawn.length = 0;
    board.update();
    expect(drawn).toHaveLength(0);
  });

  it('moves with the arranger, on the placement protocol', () => {
    const board = createSummaryBoard(roughMeasure);
    const book = new PlacementBook();
    const { width, height, depth } = SUMMARY_BOARD_BOUNDS;
    const box = new Box3(new Vector3(-width / 2, 0, -depth / 2), new Vector3(width / 2, height, depth / 2));
    const movable = furniture(SUMMARY_PLACEMENT_KEY, board.title, board.group, new Vector3(), box);
    const arranger = new Arranger({ book, movables: () => [movable], moved: () => {}, head: () => new Vector3(0, 1.5, 2), measure: roughMeasure });
    const item = book.set(SUMMARY_PLACEMENT_KEY, [1.25, 0, -0.8], 0.5);
    expect(isControlMessage({ type: 'placement', peer_id: 0, items: [item] })).toBe(true);
    arranger.apply();
    expect(board.group.position.toArray()).toEqual([1.25, 0, -0.8]);
    expect(board.group.rotation.y).toBeCloseTo(0.5, 5);
  });
});
