import { describe, expect, it } from 'vitest';
import { nextTalkButton, readTalkButton } from './talkButton.ts';

const pad = (...down: number[]) => ({ buttons: Array.from({ length: 6 }, (_, i) => ({ pressed: down.includes(i) })) });

describe('talk button', () => {
  it('is the lower face button, and none of those the room uses', () => {
    expect(readTalkButton({ profiles: ['valve-index'], gamepad: pad(4) })).toBe(true);
    expect(readTalkButton({ profiles: ['valve-index'], gamepad: pad(0, 1, 2, 3, 5) })).toBe(false);
  });

  it('is not there on hands, bare gamepads or an absent controller', () => {
    expect(readTalkButton({ profiles: ['generic-hand-select'], gamepad: pad(4) })).toBeNull();
    expect(readTalkButton({ gamepad: { buttons: [{ pressed: true }] } })).toBeNull();
    expect(readTalkButton(null)).toBeNull();
  });

  it('counts only a press that was seen to start, and ends when the controller goes', () => {
    expect(nextTalkButton(null, true)).toBeNull();
    expect(nextTalkButton(null, false)).toBe(false);
    expect(nextTalkButton(false, true)).toBe(true);
    expect(nextTalkButton(true, true)).toBe(true);
    expect(nextTalkButton(true, null)).toBeNull();
  });
});
