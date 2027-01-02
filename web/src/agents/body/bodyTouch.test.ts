import { describe, expect, it } from 'vitest';
import { BodyTouch, FAR_M, NEAR_M, type TouchableBody } from './bodyTouch.ts';

const body = (x: number, more: Partial<TouchableBody> = {}): TouchableBody => ({ id: 'p1', sign: [x, 1.6, 0], asking: false, ...more });
const head = { x: 0, y: 1.6, z: 0 };
const at = (x: number) => ({ x, y: 1.6, z: 0 });

describe('touching an agent’s body', () => {
  it('stands the gizmo when the player is near, and holds it a little further', () => {
    const touch = new BodyTouch();
    const shown = (x: number) => touch.update(head, [body(x)], [null, null]).shown.has('p1');
    expect([NEAR_M + 0.1, NEAR_M - 0.1, NEAR_M + 0.1, FAR_M + 0.1, NEAR_M + 0.1].map(shown)).toEqual([false, true, true, false, false]);
  });

  it('stands the one of an agent that asks, from anywhere', () => {
    expect(new BodyTouch().update(head, [body(9, { asking: true })], []).shown.has('p1')).toBe(true);
  });

  it('presses once for each touch of a tip, and not for both hands twice', () => {
    const touch = new BodyTouch();
    const press = (left: number | null, right: number | null) => touch.update(head, [body(1)], [left === null ? null : at(left), right === null ? null : at(right)]).pressed;
    expect(press(0.5, null)).toEqual([]);
    expect(press(0.98, null)).toEqual(['p1']);
    expect(press(1, null)).toEqual([]);
    expect(press(1.11, null)).toEqual([]);
    expect(press(1, 1)).toEqual([]);
    expect(press(0.5, 0.5)).toEqual([]);
    expect(press(null, 1)).toEqual(['p1']);
  });

  it('cannot be touched while its gizmo does not stand', () => {
    expect(new BodyTouch().update(head, [body(5)], [at(5), null]).pressed).toEqual([]);
  });
});
