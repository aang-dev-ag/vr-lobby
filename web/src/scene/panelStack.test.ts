import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PanelStack, panelInSight } from './panelStack.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';

const panel = (dist: number | null, pressed: string[], name: string): ScenePanel => ({
  intersect: () => dist,
  aim: () => dist,
  clearAim: () => {},
  press: () => pressed.push(name) > 0,
  release: () => {},
  scroll: () => {},
});

describe('a panel drawn over everything', () => {
  it('takes the pointer although another is nearer and reports which panel was pressed', () => {
    const pressed: string[] = [];
    const seen: ScenePanel[] = [];
    const near = panel(0.5, pressed, 'near');
    const question = panel(2, pressed, 'question');
    const stack = new PanelStack(() => [near], question, (p) => seen.push(p));
    expect(stack.aim(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))).toBe(2);
    stack.press();
    expect(pressed).toEqual(['question']);
    expect(seen).toEqual([question]);
    expect(stack.covers(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))).toBe(true);
  });
});

describe('a window and a screen on one ray', () => {
  const from = new THREE.Vector3();
  const ahead = new THREE.Vector3(0, 0, -1);
  const screens = (distance: number | null) => ({ hitTest: () => (distance === null ? null : { distance }) });

  it('gives the ray to whichever is nearer', () => {
    const stack = new PanelStack(() => [panel(1.2, [], 'settings')]);
    expect(panelInSight(stack, screens(1), from, ahead)).toBeNull();
    expect(panelInSight(stack, screens(1.5), from, ahead)).toBe(1.2);
    expect(panelInSight(stack, screens(null), from, ahead)).toBe(1.2);
  });

  it('leaves it with what is drawn over everything', () => {
    const stack = new PanelStack(() => [], panel(1.2, [], 'question'));
    expect(panelInSight(stack, screens(1), from, ahead)).toBe(1.2);
  });
});
