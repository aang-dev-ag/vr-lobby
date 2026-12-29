import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PanelStack } from './panelStack.ts';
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
