import { describe, expect, it } from 'vitest';
import { fadeTimeConstant, LevelGate, mayStart, PlayerTalking, TALK_HOLD_MAX_MS, TALK_ONSET_MS, TALK_RELEASE_MS, TalkFade, TalkHold, TURN_RANGE_M, VOICE_FADE, type Turn } from './voiceFloor.ts';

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

describe('how agents’ voices give way to talk', () => {
  /** Frames every 20 ms for so long, with talk heard or not. The state after the last. */
  const run = (fade: TalkFade, from: number, ms: number, talking: boolean | ((t: number) => boolean)): boolean => {
    let low = false;
    for (let t = from; t <= from + ms; t += 20) low = fade.update(typeof talking === 'function' ? talking(t) : talking, t);
    return low;
  };

  it('goes to a level that is low and still heard, in about a second, and back a little slower', () => {
    expect(VOICE_FADE.lowGain).toBeGreaterThanOrEqual(0.15);
    expect(VOICE_FADE.lowGain).toBeLessThanOrEqual(0.4);
    for (const seconds of [VOICE_FADE.downS, VOICE_FADE.upS]) {
      expect(seconds).toBeGreaterThanOrEqual(0.7);
      expect(seconds).toBeLessThanOrEqual(1.5);
      // Where a gain that eases by this constant has got to after that long: all but there, and half-way not at once.
      const left = (t: number): number => Math.exp(-t / fadeTimeConstant(seconds));
      expect(left(seconds)).toBeLessThan(0.06);
      expect(left(seconds / 6)).toBeGreaterThan(0.5);
    }
  });

  it('does not move for a cough or a breath, and does for talk that goes on', () => {
    const fade = new TalkFade();
    expect(run(fade, 0, VOICE_FADE.onsetMs - 20, true)).toBe(false);
    expect(run(fade, 400, 2000, false)).toBe(false);
    // Short noises with quiet between them never add up.
    expect(run(fade, 3000, 5000, (t) => t % 1000 < 200)).toBe(false);
    expect(run(fade, 10_000, VOICE_FADE.onsetMs + 20, true)).toBe(true);
  });

  it('takes what begins with a break between two syllables for one talk', () => {
    const fade = new TalkFade();
    expect(run(fade, 0, VOICE_FADE.onsetMs + 100, (t) => t < 100 || t > 100 + VOICE_FADE.gapMs - 60)).toBe(true);
  });

  it('stays low over a breath between two sentences, and comes back once it has been quiet', () => {
    const fade = new TalkFade();
    run(fade, 0, 1000, true);
    expect(run(fade, 1020, VOICE_FADE.holdMs - 40, false)).toBe(true);
    expect(run(fade, 1020 + VOICE_FADE.holdMs - 20, 1000, true)).toBe(true);
    const quietFrom = 1020 + VOICE_FADE.holdMs + 1000;
    expect(run(fade, quietFrom, VOICE_FADE.holdMs - 40, false)).toBe(true);
    expect(run(fade, quietFrom + VOICE_FADE.holdMs - 20, 40, false)).toBe(false);
    // And goes down again for the next talk.
    expect(run(fade, quietFrom + 5000, VOICE_FADE.onsetMs + 20, true)).toBe(true);
  });

  it('comes back from what goes on without a break for too long, until it has been quiet', () => {
    const fade = new TalkFade();
    expect(run(fade, 0, VOICE_FADE.maxMs - 20, true)).toBe(true);
    expect(run(fade, VOICE_FADE.maxMs, 60_000, true)).toBe(false);
    const quietFrom = VOICE_FADE.maxMs + 60_020;
    run(fade, quietFrom, VOICE_FADE.holdMs, false);
    expect(run(fade, quietFrom + VOICE_FADE.holdMs + 20, VOICE_FADE.onsetMs + 20, true)).toBe(true);
  });

  it('hears the friend from one level on and until a lower one, so that a voice near the line does not flicker', () => {
    const gate = new LevelGate();
    const between = (VOICE_FADE.friendOn + VOICE_FADE.friendOff) / 2;
    expect(gate.hear(between)).toBe(false);
    expect(gate.hear(VOICE_FADE.friendOn + 0.01)).toBe(true);
    expect(gate.hear(between)).toBe(true);
    expect(gate.hear(VOICE_FADE.friendOff - 0.001)).toBe(false);
    expect(gate.hear(between)).toBe(false);
  });
});
