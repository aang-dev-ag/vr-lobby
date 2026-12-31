import { describe, expect, it } from 'vitest';
import { mayStart, PlayerTalking, TALK_HOLD_MAX_MS, TALK_ONSET_MS, TALK_RELEASE_MS, TalkHold, TURN_RANGE_M, type Turn } from './voiceFloor.ts';

describe('whether the player talks', () => {
  const heard = { held: false, heard: true };
  const quiet = { held: false, heard: false };

  it('does not count a cough, and counts what goes on', () => {
    const talking = new PlayerTalking();
    talking.hear(heard, 0);
    talking.hear(heard, TALK_ONSET_MS - 1);
    expect(talking.now(TALK_ONSET_MS - 1)).toBe(false);
    talking.hear(quiet, TALK_ONSET_MS);
    talking.hear(heard, TALK_ONSET_MS + 10);
    expect(talking.now(TALK_ONSET_MS + 10)).toBe(false);
    talking.hear(heard, 2 * TALK_ONSET_MS + 10);
    expect(talking.now(2 * TALK_ONSET_MS + 10)).toBe(true);
  });

  it('lasts over a breath, and ends when it stays quiet or nothing more is said of it', () => {
    const talking = new PlayerTalking();
    talking.hear({ held: true, heard: false }, 0);
    expect(talking.now(0)).toBe(true);
    talking.hear(quiet, TALK_RELEASE_MS - 1);
    expect(talking.now(TALK_RELEASE_MS - 1)).toBe(true);
    // A word after the breath counts at once.
    talking.hear(heard, TALK_RELEASE_MS - 1);
    expect(talking.now(2 * TALK_RELEASE_MS - 2)).toBe(true);
    expect(talking.now(2 * TALK_RELEASE_MS)).toBe(false);
  });
});

describe('how long agents wait for talk', () => {
  it('is not for ever where a microphone hears something without a break', () => {
    const talking = new PlayerTalking();
    // Music, or a room that is never quiet: heard in every frame.
    for (let ms = 0; ms <= TALK_HOLD_MAX_MS + 2000; ms += 100) {
      talking.hear({ held: false, heard: true }, ms);
      const waited = ms - TALK_ONSET_MS;
      if (waited >= 0) expect(talking.holds(ms)).toBe(waited < TALK_HOLD_MAX_MS);
    }
    expect(talking.now(TALK_HOLD_MAX_MS + 2000)).toBe(true);
    // Once it has been quiet, talk counts again.
    const later = 2 * TALK_HOLD_MAX_MS + 10_000;
    talking.hear({ held: false, heard: false }, later);
    expect(talking.holds(later)).toBe(false);
    talking.hear({ held: true, heard: false }, later + 100);
    expect(talking.holds(later + 100)).toBe(true);
  });

  it('lasts as long as the talk control is held', () => {
    const talking = new PlayerTalking();
    for (let ms = 0; ms <= 3 * TALK_HOLD_MAX_MS; ms += 100) {
      talking.hear({ held: true, heard: false }, ms);
      expect(talking.holds(ms)).toBe(true);
    }
  });

  it('is bounded for a friend whose page says without end that they talk', () => {
    const hold = new TalkHold();
    expect(hold.holds(true, 0)).toBe(true);
    expect(hold.holds(true, TALK_HOLD_MAX_MS - 1)).toBe(true);
    expect(hold.holds(true, TALK_HOLD_MAX_MS)).toBe(false);
    expect(hold.holds(false, TALK_HOLD_MAX_MS + 1)).toBe(false);
    expect(hold.holds(true, TALK_HOLD_MAX_MS + 2)).toBe(true);
  });
});

describe('who may speak', () => {
  const turn = (x: number, more: Partial<Turn> = {}): Turn => ({ at: { x, y: 1.5, z: 0 }, playing: false, took: null, ...more });

  it('waits for one that is heard or had its turn first, near it', () => {
    expect(mayStart(turn(0), [turn(1, { playing: true, took: 1 })])).toBe(false);
    expect(mayStart(turn(0), [turn(1, { took: 1 })])).toBe(false);
    expect(mayStart(turn(0), [turn(TURN_RANGE_M + 0.1, { playing: true, took: 1 })])).toBe(true);
    // One that only waits holds nobody up.
    expect(mayStart(turn(0), [turn(1)])).toBe(true);
    // Its own turn is the earlier one.
    expect(mayStart(turn(0, { took: 1 }), [turn(1, { took: 2 })])).toBe(true);
  });

  it('takes a voice with no place to be beside everyone', () => {
    expect(mayStart(turn(0), [turn(9, { playing: true, took: 1, at: null })])).toBe(false);
  });
});
