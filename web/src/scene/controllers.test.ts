import { describe, expect, it } from 'vitest';
import { Controllers } from './controllers.ts';

function controller() {
  const buttons = Array.from({ length: 6 }, () => ({ pressed: false, value: 0 }));
  const source = { profiles: ['touch'], gamepad: { buttons, axes: [0, 0, 0, 0] } };
  return { source, axes: source.gamepad.axes, press: (at: number, on: boolean) => void (buttons[at] = { pressed: on, value: on ? 1 : 0 }) };
}

describe('the controllers', () => {
  it('are the lobby\'s as they are while nothing is taken', () => {
    const all = new Controllers();
    const { source, press } = controller();
    press(4, true);
    expect(all.sample('right', source, false)).toBe(source);
    expect(all.read('right')).toMatchObject({ lower: true, upper: false, stick: { x: 0, y: 0 } });
    expect(all.read('left')).toBeNull();
  });

  it('lend what is taken, and nothing else', () => {
    const all = new Controllers();
    const { source, press, axes } = controller();
    all.take(['stick', 'lower']);
    press(0, true);
    press(4, true);
    axes[3] = -1;
    const left = all.sample('left', source, false)!.gamepad!;
    expect([left.buttons[0]!.pressed, left.buttons[4]!.pressed, left.axes[3]]).toEqual([true, false, 0]);
    expect(all.read('left')).toMatchObject({ lower: true, trigger: true, stick: { x: 0, y: -1 } });
    expect(all.sample('right', source, false)).toBe(source);
  });

  it('give a button back once it was let go', () => {
    const all = new Controllers();
    const { source, press } = controller();
    all.take([], ['lower']);
    press(4, true);
    all.sample('right', source, false);
    all.take();
    expect(all.sample('right', source, false)!.gamepad!.buttons[4]!.pressed).toBe(false);
    press(4, false);
    all.sample('right', source, false);
    press(4, true);
    expect(all.sample('right', source, false)!.gamepad!.buttons[4]!.pressed).toBe(true);
  });

  it('are the lobby\'s at the wrist menu, and press nothing in the room meanwhile', () => {
    const all = new Controllers();
    const { source, press } = controller();
    all.take([], ['trigger']);
    press(0, true);
    expect(all.sample('right', source, true)).toBe(source);
    expect(all.read('right')!.trigger).toBe(false);
  });

  it('are none where a bare hand is', () => {
    const all = new Controllers();
    const { source } = controller();
    all.sample('left', { ...source, profiles: ['generic-hand'] }, false);
    expect(all.read('left')).toBeNull();
  });
});
