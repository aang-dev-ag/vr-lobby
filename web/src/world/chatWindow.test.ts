import { describe, expect, it } from 'vitest';
import type * as THREE from 'three';
import { PanelStack } from '../scene/panelStack.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { scrolledUp, windowPart } from './chatWindow.ts';

describe('chat windows', () => {
  it('tells the bar, its close button and the body apart', () => {
    expect(windowPart(0.5, 0.05, 0.1, 0.1)).toBe('bar');
    expect(windowPart(0.95, 0.05, 0.1, 0.1)).toBe('close');
    expect(windowPart(0.95, 0.5, 0.1, 0.1)).toBe('body');
    // The buttons of the bar, from the right: close, share, and the one that hands it to the desktop app where there is one.
    expect(windowPart(0.85, 0.05, 0.1, 0.1, 0.1)).toBe('share');
    expect(windowPart(0.75, 0.05, 0.1, 0.1, 0.1)).toBe('bar');
    expect(windowPart(0.75, 0.05, 0.1, 0.1, 0.1, 0.1)).toBe('desktop');
    expect(windowPart(0.65, 0.05, 0.1, 0.1, 0.1, 0.1)).toBe('bar');
    // Left of those, the one that gives the agent a body.
    expect(windowPart(0.65, 0.05, 0.1, 0.1, 0.1, 0.1, 0.1)).toBe('embody');
    expect(windowPart(0.75, 0.05, 0.1, 0.1, 0.1, 0, 0.1)).toBe('embody');
    expect(windowPart(0.55, 0.05, 0.1, 0.1, 0.1, 0.1, 0.1)).toBe('bar');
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
