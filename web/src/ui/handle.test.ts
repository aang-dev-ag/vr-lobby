import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { PullHandle } from './handle.ts';

describe('the strip that pulls a panel into the room', () => {
  it('pulls once, as the trigger goes down on it, and only while its panel shows', () => {
    const panel = new THREE.Mesh();
    panel.scale.set(0.8, 0.6, 1);
    panel.position.set(0, 1.4, -1);
    let shown = true;
    const pull = vi.fn();
    const handle = new PullHandle(() => panel, 'Pull', () => shown, pull);
    handle.update();
    handle.group.updateMatrixWorld(true);
    const from = new THREE.Vector3(0, handle.group.position.y, 0);
    const ahead = new THREE.Vector3(0, 0, -1);

    expect(handle.group.position.y).toBeGreaterThan(1.7);
    expect(handle.aim(from, ahead)).toBeCloseTo(1);
    expect(handle.press()).toBe(true);
    expect(pull).toHaveBeenCalledTimes(1);
    handle.release();
    expect(pull).toHaveBeenCalledTimes(1);

    handle.clearAim();
    expect(handle.press()).toBe(false);
    shown = false;
    handle.update();
    expect(handle.aim(from, ahead)).toBeNull();
    handle.dispose();
  });
});
