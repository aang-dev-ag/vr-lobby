import { describe, expect, it, vi } from 'vitest';
import { createFlatHudGate, createMenuSyncGate, gameShelfLabel } from './flatHudGate.ts';

describe('createFlatHudGate', () => {
  it('holds writes back while the headset is on and makes only the latest when it comes off', () => {
    const writes: string[] = [];
    const toggle = vi.fn();
    const element = {
      id: 'agent-status',
      classList: { toggle },
      get textContent() {
        return writes.at(-1) ?? '';
      },
      set textContent(text: string) {
        writes.push(text);
      },
    } as unknown as HTMLElement;
    const hud = createFlatHudGate();
    hud.text(element, 'a');
    hud.text(element, 'a');
    hud.session(true);
    hud.text(element, 'b');
    hud.text(element, 'c');
    hud.toggle(element, 'active', true);
    expect(writes).toEqual(['a']);
    expect(toggle).not.toHaveBeenCalled();
    hud.session(false);
    expect(writes).toEqual(['a', 'c']);
    expect(toggle).toHaveBeenCalledWith('active', true);
  });
});

describe('createMenuSyncGate', () => {
  it('syncs at once on opening and after a press, else four times a second', () => {
    const gate = createMenuSyncGate();
    expect(gate.due(0, null, false)).toBe(false);
    expect(gate.due(10, 'left', false)).toBe(true);
    expect(gate.due(22, 'left', false)).toBe(false);
    gate.poke();
    expect(gate.due(35, 'left', false)).toBe(true);
    expect(gate.due(284, 'left', false)).toBe(false);
    expect(gate.due(285, 'left', false)).toBe(true);
    expect(gate.due(300, null, false)).toBe(false);
    expect(gate.due(600, null, true)).toBe(true);
    expect(gate.due(612, null, true)).toBe(false);
  });
});

describe('gameShelfLabel', () => {
  it('says where the shelf stands', () => {
    expect(gameShelfLabel(false, 3, false, true)).toBe('Game Shelf');
    expect(gameShelfLabel(true, 1, true, true)).toBe('Game Shelf: 1 game');
    expect(gameShelfLabel(true, null, true, true)).toBe('Game Shelf: update helper');
    expect(gameShelfLabel(true, null, false, false)).toBe('Game Shelf: waiting for helper');
  });
});
