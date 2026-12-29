import { describe, expect, it } from 'vitest';
import { BodyTouch, FAR_M, NEAR_M, type TouchableBody } from './bodyTouch.ts';

const body = (x: number, more: Partial<TouchableBody> = {}): TouchableBody => ({ id: 'p1', icon: [x, 1.6, 0], asking: false, open: false, ...more });
const head = { x: 0, y: 1.6, z: 0 };
const at = (x: number) => ({ x, y: 1.6, z: 0 });

describe('touching an agent’s body', () => {
  it('shows the icon when the player is near, and holds it a little further', () => {
    const touch = new BodyTouch();
    const kind = (x: number) => touch.update(head, [body(x)], [null, null]).icons.get('p1');
    expect(kind(NEAR_M + 0.1)).toBeUndefined();
    expect(kind(NEAR_M - 0.1)).toBe('talk');
    expect(kind(NEAR_M + 0.1)).toBe('talk');
    expect(kind(FAR_M + 0.1)).toBeUndefined();
    expect(kind(NEAR_M + 0.1)).toBeUndefined();
    expect(touch.update(head, [body(1, { open: true })], []).icons.get('p1')).toBe('open');
  });

  it('shows one that asks from anywhere', () => {
    expect(new BodyTouch().update(head, [body(9, { asking: true })], []).icons.get('p1')).toBe('asks');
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

  it('cannot be touched while its icon is not shown', () => {
    expect(new BodyTouch().update(head, [body(5)], [at(5), null]).pressed).toEqual([]);
  });
});
