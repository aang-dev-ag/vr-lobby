import { describe, expect, it } from 'vitest';
import { mayStart, PlayerTalking, TALK_ONSET_MS, TALK_RELEASE_MS, TURN_RANGE_M, type Turn } from './voiceFloor.ts';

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
