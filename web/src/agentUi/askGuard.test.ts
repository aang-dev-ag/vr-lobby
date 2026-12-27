import { describe, expect, it } from 'vitest';
import { ASK_GUARD_MS, AskGuard } from './askGuard.ts';

describe('AskGuard', () => {
  function setup() {
    let t = 1000;
    const guard = new AskGuard(() => t);
    return { guard, pass: (ms: number): void => void (t += ms) };
  }

  it('is closed for a while after each new question, not after the same one again', () => {
    const { guard, pass } = setup();
    expect(guard.closed).toBe(false);
    guard.ask('p1');
    pass(ASK_GUARD_MS - 1);
    expect(guard.closed).toBe(true);
    guard.ask('p1');
    pass(1);
    expect(guard.closed).toBe(false);
    guard.ask('p2');
    expect(guard.closed).toBe(true);
    guard.ask(null);
    expect(guard.closed).toBe(false);
  });

  it('ignores a click whose press began too early, however late it ends', () => {
    const { guard, pass } = setup();
    guard.ask('p1');
    expect(guard.click()).toBe(false);
    guard.down();
    pass(ASK_GUARD_MS * 3);
    expect(guard.click()).toBe(false);
    // The next one counts, and so does a key, which comes without a pointer.
    guard.down();
    expect(guard.click()).toBe(true);
    expect(guard.click()).toBe(true);
  });

  it('starts again when the question comes into view', () => {
    const { guard, pass } = setup();
    guard.ask('p1');
    pass(5000);
    guard.appeared();
    expect(guard.closed).toBe(true);
  });
});
