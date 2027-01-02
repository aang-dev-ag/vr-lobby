import { describe, expect, it } from 'vitest';
import { Card, Html, Text, type UiElement } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { giveRoom, hasHtml } from './htmlRoom.ts';

const rooms = (children: readonly UiElement[], view = 800) => giveRoom(children, 900, view, roughMeasure).map((c) => (c.type === 'Html' ? c.room : c.type));

describe('the room of HTML in a window pulled to a size', () => {
  it('is all of it, or what the rest of the window leaves', () => {
    expect(rooms([Html('a', 300)])).toEqual([800]);
    const [, room] = rooms([Text('above'), Html('a')]);
    expect(room).toBeGreaterThan(600);
    expect(room).toBeLessThan(800);
    expect(rooms([Text('above'), Html('a')], 100)[1]).toBe(160);
  });

  it('is not shared out between several, nor given to one inside a card', () => {
    expect(rooms([Html('a'), Html('b')])).toEqual([undefined, undefined]);
    expect(rooms([Card('c', [Html('a')])])).toEqual(['Card']);
    expect([hasHtml([Card('c', [Html('a')])]), hasHtml([Text('a')])]).toEqual([true, false]);
  });
});
