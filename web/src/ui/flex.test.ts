import { describe, expect, it } from 'vitest';
import { Button, Text, type UiElement } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { layoutElements } from './layout.ts';

/** Three things 300 wide in a row with 20 between them: 940 across side by side. */
const row = (wrap: boolean, grow = false): UiElement => ({
  type: 'Flex',
  direction: 'row',
  gap: 20,
  padding: 0,
  justify: 'start',
  align: 'center',
  ...(wrap ? { wrap } : {}),
  children: ['a', 'b', 'c'].map((label): UiElement => ({ ...Button(label, () => {}), sizing: { width: 300, ...(grow ? { grow: 1 } : {}) } }) as UiElement),
});
const boxes = (el: UiElement, width: number) => {
  const layout = layoutElements([el], width, roughMeasure);
  return { height: layout.height, at: layout.hits.filter((h) => h.press).map((h) => ({ x: Math.round(h.x), y: Math.round(h.y), w: Math.round(h.w) })) };
};

describe('a row that wraps', () => {
  it('is one line where all of it fits', () => {
    const { at } = boxes(row(true), 1000);
    expect(at.map((b) => b.x)).toEqual([0, 320, 640]);
    expect(new Set(at.map((b) => b.y)).size).toBe(1);
    expect(boxes(row(true), 1000)).toEqual(boxes(row(false), 1000));
  });

  it('goes on in a further line with what does not fit, at the width each asked for', () => {
    const wide = boxes(row(true), 1000);
    const { at, height } = boxes(row(true), 700);
    expect(at.map((b) => b.x)).toEqual([0, 320, 0]);
    expect(at.map((b) => b.w)).toEqual([300, 300, 300]);
    expect(at[1]!.y).toBe(at[0]!.y);
    expect(at[2]!.y).toBeGreaterThan(at[0]!.y);
    // Two lines and the gap between them.
    expect(height).toBe(wide.height * 2 + 20);
  });

  it('has one in each line where the room is less than two of them', () => {
    const { at } = boxes(row(true), 400);
    expect(at.map((b) => b.x)).toEqual([0, 0, 0]);
    expect(new Set(at.map((b) => b.y)).size).toBe(3);
  });

  it('shares the spare room of each line among those in it that grow', () => {
    const { at } = boxes(row(true, true), 700);
    expect(at.map((b) => b.w)).toEqual([340, 340, 700]);
  });

  it('is made narrower, as before, where it does not wrap', () => {
    const { at } = boxes(row(false), 700);
    expect(new Set(at.map((b) => b.y)).size).toBe(1);
    expect(at.at(-1)!.x + at.at(-1)!.w).toBeLessThanOrEqual(700);
  });

  it('is as tall as what is in it at the width it grew to, not at the width it asked for', () => {
    const words = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen';
    const card = (width?: number): UiElement => ({ type: 'Card', title: 'A card', children: [Text(words)], ...(width ? { sizing: { width, grow: 1 } } : {}) });
    const grown: UiElement = { type: 'Flex', direction: 'row', gap: 0, padding: 0, justify: 'start', align: 'stretch', wrap: true, children: [card(300)] };
    expect(layoutElements([grown], 1200, roughMeasure).height).toBe(layoutElements([card()], 1200, roughMeasure).height);
    expect(layoutElements([grown], 1200, roughMeasure).height).toBeLessThan(layoutElements([card()], 300, roughMeasure).height);
  });
});
