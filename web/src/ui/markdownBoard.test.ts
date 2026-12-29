import { Box3, Raycaster, Vector3 } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createSummaryBoard, SUMMARY_TITLE } from '../changes/summaryBoard.ts';
import {
  SUMMARY_BOARD_BOUNDS,
  SUMMARY_BOARD_HEIGHT_M,
  SUMMARY_BOARD_POSITION,
  SUMMARY_BOARD_WIDTH_M,
  SUMMARY_BOARD_YAW_RAD,
  SUMMARY_PLACEMENT_KEY,
} from '../changes/summaryBounds.ts';
import { Arranger } from '../place/arranger.ts';
import { furniture } from '../place/movables.ts';
import { PlacementBook } from '../place/placements.ts';
import { isControlMessage } from '../protocol/packets.ts';
import { roughMeasure } from './fonts.ts';
import { MarkdownBoard, stripMatchingHeading } from './markdownBoard.ts';
import type { Op } from './ops.ts';

beforeAll(() => {
  const ctx = new Proxy({ measureText: (s: string) => ({ width: s.length * 16 }) } as Record<string, unknown>, {
    get: (target, name) => target[name as string] ?? (() => undefined),
    set: () => true,
  });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) });
});

type TextOp = Extract<Op, { op: 'text' }>;
const texts = (board: MarkdownBoard): TextOp[] => board.layoutOps.filter((op): op is TextOp => op.op === 'text');
const reads = (board: MarkdownBoard): string => texts(board).map((op) => op.text.trim()).join(' ');

/** A ray from 1 m in front of the board aimed at pixel `(x, y)` on its 1024 × 1152 face. */
function ray(board: MarkdownBoard, x: number, y: number) {
  const sheet = board.group.children.at(-1)!;
  sheet.updateWorldMatrix(true, false);
  const lx = x / 1024 - 0.5;
  const ly = 0.5 - y / 1152;
  const at = sheet.localToWorld(new Vector3(lx, ly, 0));
  const from = sheet.localToWorld(new Vector3(lx, ly, 1));
  return [from, at.sub(from).normalize()] as const;
}

describe('MarkdownBoard', () => {
  it('stands at the summary position and yaw, and intersects only on the front face', () => {
    const board = createSummaryBoard(roughMeasure);
    expect(board.group.visible).toBe(true);
    expect(board.group.name).toBe('summary-board');
    expect(board.group.position.toArray()).toEqual([SUMMARY_BOARD_POSITION[0], 0, SUMMARY_BOARD_POSITION[2]]);
    expect(board.group.rotation.y).toBeCloseTo(SUMMARY_BOARD_YAW_RAD, 5);
    expect(board.intersect(...ray(board, 512, 576))).toBeCloseTo(1, 4);
    expect(board.intersect(...ray(board, 1200, 576))).toBeNull();
  });

  it('is solid from behind and rejects rear rays', () => {
    const board = createSummaryBoard(roughMeasure);
    board.group.updateMatrixWorld(true);
    const [from, towards] = ray(board, 512, 576);
    const behind = from.clone().addScaledVector(towards, 2);
    const back = towards.clone().negate();
    expect(new Raycaster(behind, back).intersectObject(board.group)).not.toHaveLength(0);
    expect(board.intersect(behind, back)).toBeNull();
  });

  it('renders the full summary Markdown without truncation', () => {
    const board = createSummaryBoard(roughMeasure);
    expect(board.title).toBe(SUMMARY_TITLE);
    expect(board.maxScroll).toBeGreaterThan(0);

    const allText = reads(board);
    expect(allText).not.toContain('not shown');
    expect(allText).toContain('Full Multi-Screen VR Workspace');
    expect(allText).toContain('First 5 things to try');
    expect(allText).toContain('update your lobby bridge');

    const ops = texts(board);
    expect(ops.some((op) => op.weight === 700 && op.size >= 40)).toBe(true);
    expect(ops.some((op) => op.weight === 700 && op.size === 38)).toBe(true);
    expect(ops.some((op) => op.italic === true)).toBe(true);
    expect(ops.some((op) => op.text === '1.')).toBe(true);
    expect(ops.some((op) => op.text === '5.')).toBe(true);
    expect(board.layoutOps.some((op) => op.op === 'box' && op.w === 12 && op.h === 12)).toBe(true);
    expect(board.layoutOps.some((op) => op.op === 'box' && op.h === 3)).toBe(true);
  });

  it('strips only a leading H1 matching the pinned header title', () => {
    expect(stripMatchingHeading('My Title', '# My Title\n\nBody')).toBe('Body');
    expect(stripMatchingHeading('My Title', '# my title\n\nBody')).toBe('Body');
    expect(stripMatchingHeading('My Title', '# Different Heading\n\nBody')).toBe('# Different Heading\n\nBody');
    const custom = new MarkdownBoard({
      title: 'Pinned',
      markdown: '# Different Heading\n\nHello',
      position: [0, 1.45, 0],
      yaw: 0,
      measure: roughMeasure,
    });
    expect(reads(custom)).toContain('Different Heading');
  });

  it('scrolls smoothly and clamps within [0, maxScroll]', () => {
    const board = createSummaryBoard(roughMeasure);
    expect(board.scrollOffset).toBe(0);
    board.scroll(-200);
    expect(board.scrollOffset).toBe(0);
    board.scroll(250);
    expect(board.scrollOffset).toBe(250);
    board.scroll(board.maxScroll + 5000);
    expect(board.scrollOffset).toBe(board.maxScroll);
  });

  it('supports footer Down, Up, and Top buttons and ignores disabled presses', () => {
    const board = createSummaryBoard(roughMeasure);
    // At top: Up and Top are disabled.
    board.aim(...ray(board, 160, 1078));
    expect(board.press()).toBe(false);
    board.aim(...ray(board, 884, 1078));
    expect(board.press()).toBe(false);

    // Down scrolls forward.
    board.aim(...ray(board, 420, 1078));
    expect(board.press()).toBe(true);
    const afterDown = board.scrollOffset;
    expect(afterDown).toBeGreaterThan(0);

    // Press Down again to go deeper, then Up, then Top.
    board.aim(...ray(board, 420, 1078));
    expect(board.press()).toBe(true);
    expect(board.scrollOffset).toBeGreaterThan(afterDown);

    board.aim(...ray(board, 160, 1078));
    expect(board.press()).toBe(true);
    expect(board.scrollOffset).toBe(afterDown);

    board.aim(...ray(board, 884, 1078));
    expect(board.press()).toBe(true);
    expect(board.scrollOffset).toBe(0);
  });

  it('supports pointer-drag scrolling on the body', () => {
    const board = createSummaryBoard(roughMeasure);
    board.aim(...ray(board, 480, 600));
    expect(board.press()).toBe(true);
    board.aim(...ray(board, 480, 350));
    expect(board.scrollOffset).toBeCloseTo(250, 1);
    board.release();
    board.aim(...ray(board, 480, 200));
    expect(board.scrollOffset).toBeCloseTo(250, 1);
  });

  it('supports scrollbar jump and drag scrolling', () => {
    const board = createSummaryBoard(roughMeasure);
    board.aim(...ray(board, 990, 500));
    expect(board.press()).toBe(true);
    const jumped = board.scrollOffset;
    expect(jumped).toBeGreaterThan(0);
    board.aim(...ray(board, 990, 950));
    expect(board.scrollOffset).toBeGreaterThan(jumped);
    expect(board.scrollOffset).toBeCloseTo(board.maxScroll, 1);
    board.release();
  });

  it('moves with Arranger and validates on the placement protocol', () => {
    const board = createSummaryBoard(roughMeasure);
    const book = new PlacementBook();
    const box = new Box3(
      new Vector3(-SUMMARY_BOARD_WIDTH_M / 2, 0, -SUMMARY_BOARD_BOUNDS.depth / 2),
      new Vector3(SUMMARY_BOARD_WIDTH_M / 2, SUMMARY_BOARD_BOUNDS.height, SUMMARY_BOARD_BOUNDS.depth / 2),
    );
    expect(SUMMARY_BOARD_BOUNDS.height).toBeCloseTo(SUMMARY_BOARD_POSITION[1] + SUMMARY_BOARD_HEIGHT_M / 2, 5);
    const movable = furniture(SUMMARY_PLACEMENT_KEY, board.group, new Vector3(), box);
    const arranger = new Arranger({ book, movables: () => [movable], moved: () => {} });
    const item = book.set(SUMMARY_PLACEMENT_KEY, [1.25, 0, -0.8], 0.5);
    expect(isControlMessage({ type: 'placement', peer_id: 0, items: [item] })).toBe(true);
    arranger.apply();
    expect(board.group.position.toArray()).toEqual([1.25, 0, -0.8]);
    expect(board.group.rotation.y).toBeCloseTo(0.5, 5);
  });
});
