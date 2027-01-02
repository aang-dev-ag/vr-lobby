import { describe, expect, it } from 'vitest';
import type { WorldVoiceMessage } from '../../world/types.ts';
import { PAUSE_GONE_MS, PAUSE_REPEAT_MS, PAUSE_TIMEOUT_MS, pauseButton, VoicePauses } from './voicePause.ts';

function pauses() {
  const state = { time: 0, here: true, gone: [] as Array<[string, boolean]> };
  const sent: WorldVoiceMessage[] = [];
  const held = new VoicePauses({ send: (m) => sent.push(m), hasPuppet: () => state.here, gone: (puppet, own) => state.gone.push([puppet, own]), now: () => state.time });
  return { held, sent, state };
}

describe('the button over a puppet', () => {
  it('is there while its agent gives an answer or is held, and says what a press does', () => {
    expect(pauseButton({ answering: false, held: false })).toBeNull();
    expect(pauseButton({ answering: true, held: false })).toBe('pause');
    expect(pauseButton({ answering: true, held: true })).toBe('resume');
    // Held with nothing more to say, or on a page that does not hear it: still to be let go.
    expect(pauseButton({ answering: false, held: true })).toBe('resume');
  });
});

describe('which puppets are held', () => {
  it('holds this side’s at a press, lets it go at the next, and tells the friend each time', () => {
    const { held, sent } = pauses();
    expect(held.press('p1', true)).toBe(true);
    expect(held.isHeld('p1', true)).toBe(true);
    expect(held.isHeld('p1', false)).toBe(false);
    expect(held.press('p1', true)).toBe(false);
    expect(held.isHeld('p1', true)).toBe(false);
    expect(sent).toEqual([
      { type: 'world_voice_pause', actor: 'p1', on: true },
      { type: 'world_voice_pause', actor: 'p1', on: false },
    ]);
  });

  it('asks the friend’s page for the friend’s, and takes what that page says holds', () => {
    const { held, sent } = pauses();
    held.press('q1', false);
    expect(sent).toEqual([{ type: 'world_voice_pause', actor: 'q1', on: true, yours: true }]);
    expect(held.isHeld('q1', false)).toBe(true);
    // The two pressed at once, and the friend's press was the later one there.
    held.handle({ type: 'world_voice_pause', actor: 'q1', on: false });
    expect(held.isHeld('q1', false)).toBe(false);
  });

  it('holds its own when the friend presses, and answers with what holds', () => {
    const { held, sent } = pauses();
    held.handle({ type: 'world_voice_pause', actor: 'p1', on: true, yours: true });
    expect(held.isHeld('p1', true)).toBe(true);
    expect(sent).toEqual([{ type: 'world_voice_pause', actor: 'p1', on: true }]);
    expect(held.held()).toEqual([{ puppet: 'p1', own: true }]);
  });

  it('says again that its own is held, for as long as it is, and gives up a friend’s that is not said again', () => {
    const { held, sent, state } = pauses();
    held.press('p1', true);
    held.handle({ type: 'world_voice_pause', actor: 'q1', on: true });
    sent.length = 0;
    state.time = PAUSE_REPEAT_MS - 1;
    held.update();
    expect(sent).toEqual([]);
    for (let i = 0; i < 100; i++) {
      state.time += PAUSE_REPEAT_MS;
      held.update();
      if (state.time < PAUSE_TIMEOUT_MS) held.handle({ type: 'world_voice_pause', actor: 'q1', on: true });
    }
    expect(sent).toHaveLength(100);
    expect(held.isHeld('p1', true)).toBe(true);
    expect(held.isHeld('q1', false)).toBe(false);
  });

  it('lets go of one that left the room, not of one that is only late', () => {
    const { held, state } = pauses();
    held.press('p1', true);
    state.here = false;
    held.update();
    state.time = PAUSE_GONE_MS - 1;
    held.update();
    state.here = true;
    held.update();
    state.here = false;
    state.time += PAUSE_GONE_MS - 1;
    held.update();
    expect(held.isHeld('p1', true)).toBe(true);
    state.time += PAUSE_GONE_MS;
    held.update();
    expect(held.isHeld('p1', true)).toBe(false);
    expect(state.gone).toEqual([['p1', true]]);
  });

  it('forgets the friend’s when they leave, and hands its own to the build that takes the page over', () => {
    const { held } = pauses();
    held.press('p1', true);
    held.handle({ type: 'world_voice_pause', actor: 'q1', on: true });
    held.peerClosed();
    expect(held.held()).toEqual([{ puppet: 'p1', own: true }]);
    const next = pauses();
    next.held.restore(held.snapshot());
    expect(next.held.isHeld('p1', true)).toBe(true);
    next.held.update();
    expect(next.sent).toEqual([{ type: 'world_voice_pause', actor: 'p1', on: true }]);
  });
});
