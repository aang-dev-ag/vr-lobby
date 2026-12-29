import { describe, expect, it } from 'vitest';
import type * as THREE from 'three';
import { PanelStack } from '../scene/panelStack.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { chipsOf, scrolledUp, windowPart, windowRows } from './chatWindow.ts';

describe('chat windows', () => {
  it('tells the bar, its buttons and the body apart', () => {
    expect(windowPart(0.5, 0.05, 0.1, 0.1)).toBe('bar');
    expect(windowPart(0.95, 0.05, 0.1, 0.1)).toBe('close');
    expect(windowPart(0.85, 0.05, 0.1, 0.1, 0.1)).toBe('share');
    expect(windowPart(0.95, 0.5, 0.1, 0.1)).toBe('body');
    const chips = [{ chip: 'thoughts' as const, from: 0, to: 0.3 }, { chip: 'log' as const, from: 0.3, to: 0.5 }];
    expect(windowPart(0.1, 0.15, 0.1, 0.1, 0.1, 0.1, chips)).toBe('thoughts');
    expect(windowPart(0.4, 0.15, 0.1, 0.1, 0.1, 0.1, chips)).toBe('log');
    expect(windowPart(0.9, 0.15, 0.1, 0.1, 0.1, 0.1, chips)).toBe('body');
    expect(windowPart(0.1, 0.25, 0.1, 0.1, 0.1, 0.1, chips)).toBe('body');
  });

  it('has a button for the panel and for the desktop app where there is one, all within the window', () => {
    expect(chipsOf({}, 28).map((c) => c.chip)).toEqual(['thoughts', 'log', 'come']);
    for (const width of [18, 28, 50]) {
      const chips = chipsOf({ panel: 'closed', canDesktop: true }, width);
      expect(chips.map((c) => c.chip)).toEqual(['thoughts', 'log', 'come', 'panel', 'desktop']);
      expect(chips.at(-1)!.to).toBeLessThanOrEqual(width);
    }
  });

  it('puts thoughts and the log between the lines, by their time, only when asked for', () => {
    const chat = [
      { id: 1, at_ms: 10, from: 'player' as const, text: 'go' },
      { id: 2, at_ms: 30, from: 'agent' as const, text: 'done' },
    ];
    const trace = [
      { seq: 1, at_ms: 20, kind: 'thought' as const, text: 'hm' },
      { seq: 2, at_ms: 25, kind: 'tool' as const, text: 'Read' },
    ];
    const rows = (thoughts: boolean, log: boolean, of = trace) => windowRows(chat, of, { thoughts, log }, (t) => [t]).filter((r) => r.kind !== 'who').map((r) => r.text);
    expect(rows(false, false)).toEqual(['go', 'done']);
    expect(rows(true, false)).toEqual(['go', 'hm', 'done']);
    expect(rows(true, true)).toEqual(['go', 'hm', 'Read', 'done']);
    expect(rows(false, true, [])).toEqual(['go', 'done', 'Nothing in the log yet.']);
  });

  it('scrolls up from the end, and no further than there is to read', () => {
    expect(scrolledUp(0, -3, 40, 14)).toBe(3);
    expect(scrolledUp(3, 5, 40, 14)).toBe(0);
    expect(scrolledUp(0, -100, 40, 14)).toBe(26);
    expect(scrolledUp(0, -5, 10, 14)).toBe(0);
  });
});

describe('PanelStack', () => {
  const panel = (dist: number | null) => {
    const calls: string[] = [];
    const p: ScenePanel & { calls: string[]; dist: number | null } = {
      calls,
      dist,
      intersect() {
        return p.dist;
      },
      aim() {
        calls.push('aim');
        return p.dist;
      },
      clearAim: () => void calls.push('clear'),
      press() {
        calls.push('press');
        return true;
      },
      release: () => void calls.push('release'),
      scroll: (dy) => void calls.push(`scroll ${dy}`),
    };
    return p;
  };
  const v = {} as THREE.Vector3;

  it('gives the pointer to the nearest panel, and keeps it with the one that is held', () => {
    const far = panel(3);
    const near = panel(1);
    const stack = new PanelStack(() => [far, near]);
    expect(stack.intersect(v, v)).toBe(1);
    expect(stack.aim(v, v)).toBe(1);
    expect(stack.press()).toBe(true);
    stack.scroll(2);
    expect(near.calls).toEqual(['aim', 'press', 'scroll 2']);
    // The other one comes nearer while this one is held: it stays with the held one.
    far.dist = 0.5;
    expect(stack.aim(v, v)).toBe(1);
    stack.release();
    expect(stack.aim(v, v)).toBe(0.5);
    expect(near.calls).toEqual(['aim', 'press', 'scroll 2', 'aim', 'release', 'clear']);
    expect(far.calls).toEqual(['aim']);
    far.dist = near.dist = null;
    expect(stack.aim(v, v)).toBeNull();
    expect(stack.press()).toBe(false);
  });
});
