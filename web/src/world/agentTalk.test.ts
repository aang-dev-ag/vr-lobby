import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIP_RATE } from '../audio/clip.ts';
import type { ClipRecorder } from '../audio/clipRecorder.ts';
import { AgentTalk, TRANSCRIPT_TIMEOUT_MS, type AgentTalkOptions, type TalkNote } from './agentTalk.ts';

const speech = (sec: number): Float32Array => Float32Array.from({ length: CLIP_RATE * sec }, (_, i) => 0.3 * Math.sin(i / 5));

/**
 * The page around it, as main.ts wires it: the outgoing track follows the player's mute, a game's
 * voice chat and the hold, and nothing else ever sets it.
 */
function setup(over: Partial<AgentTalkOptions<string>> = {}) {
  const voice = { muted: false, paused: false, sending: true };
  const recorders: Array<ClipRecorder & { cancelled: boolean; samples: Float32Array }> = [];
  const notes: TalkNote[] = [];
  const states: string[] = [];
  const send = vi.fn(async (_wav: Uint8Array, _context: string) => true);
  const apply = (): void => {
    voice.sending = !voice.muted && !voice.paused && !talk.holding;
  };
  const talk: AgentTalk<string> = new AgentTalk<string>({
    unavailable: () => null,
    openMic: async () => ({}) as MediaStreamTrack,
    record: async () => {
      const recorder = {
        samples: speech(1),
        cancelled: false,
        onEnded: null,
        stop: async () => recorder.samples,
        cancel: () => void (recorder.cancelled = true),
      };
      recorders.push(recorder);
      return recorder;
    },
    onHold: apply,
    context: () => 'ball',
    send,
    onChange: (state, note) => {
      states.push(state);
      if (note) notes.push(note);
    },
    ...over,
  });
  return { talk, voice, apply, recorders, notes, states, send };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('AgentTalk', () => {
  it('cuts the voice from the friend at the press, sends on release and shows the transcript', async () => {
    const { talk, voice, states, notes, send } = setup();
    const pressed = talk.press('key');
    expect(voice.sending).toBe(false); // before the recorder is even there
    await pressed;
    expect(talk.state).toBe('listening');
    talk.release('key');
    expect(voice.sending).toBe(true);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].length).toBe(44 + CLIP_RATE * 2);
    expect(send.mock.calls[0][1]).toBe('ball');
    expect(talk.state).toBe('waiting');
    talk.transcript({ text: 'a red ball' });
    expect(states).toEqual(['starting', 'listening', 'waiting', 'idle']);
    expect(notes).toEqual([{ kind: 'heard', text: 'a red ball' }]);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('leaves muted=%s, paused for a game=%s as it was, and works in it', async (muted, paused) => {
    const { talk, voice, apply, send } = setup();
    Object.assign(voice, { muted, paused });
    apply();
    const before = { ...voice };
    await talk.press('key');
    expect(voice).toEqual({ ...before, sending: false });
    talk.release('key');
    expect(voice).toEqual(before);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps a mute that the player sets while holding', async () => {
    const { talk, voice, apply } = setup();
    await talk.press('key');
    voice.muted = true;
    apply();
    talk.release('key');
    expect(voice.sending).toBe(false);
    voice.muted = false;
    apply();
    expect(voice.sending).toBe(true);
  });

  it('gives the voice back on every other way out, and sends nothing', async () => {
    const outs: Array<[string, (c: ReturnType<typeof setup>) => void]> = [
      ['cancelled (tab hidden, VR ended)', ({ talk }) => talk.cancel({ kind: 'problem', text: 'x' })],
      ['microphone lost', ({ recorders }) => recorders[0].onEnded?.()],
      ['bridge lost', ({ talk }) => talk.linkLost()],
      ['live update', ({ talk }) => talk.dispose()],
    ];
    for (const [name, out] of outs) {
      const ctx = setup();
      await ctx.talk.press('key');
      out(ctx);
      expect(ctx.voice.sending, name).toBe(true);
      expect(ctx.recorders[0].cancelled, name).toBe(true);
      ctx.talk.release('key');
      await settle();
      expect(ctx.send, name).not.toHaveBeenCalled();
      expect(ctx.talk.state, name).toBe('idle');
    }
  });

  it('says why when there is no microphone or no recorder, and gives the voice back', async () => {
    const no = async (): Promise<never> => {
      throw new Error('No microphone');
    };
    for (const over of [{ openMic: no }, { record: no }]) {
      const { talk, voice, notes } = setup(over);
      await talk.press('key');
      expect(voice.sending).toBe(true);
      expect(talk.state).toBe('idle');
      expect(notes).toEqual([{ kind: 'problem', text: 'No microphone' }]);
    }
  });

  it('does not touch the voice when the agent cannot be reached', async () => {
    const { talk, voice, notes, recorders } = setup({ unavailable: () => 'off' });
    await talk.press('key');
    expect(voice.sending).toBe(true);
    expect(recorders).toHaveLength(0);
    expect(notes).toEqual([{ kind: 'problem', text: 'off' }]);
  });

  it('stops a recorder that turns up after the button was let go', async () => {
    const { talk, voice, recorders, notes, send } = setup();
    const pressed = talk.press('key');
    talk.release('key');
    expect(voice.sending).toBe(true);
    await pressed;
    await settle();
    expect(recorders.every((r) => r.cancelled)).toBe(true);
    expect(notes[0].kind).toBe('hint');
    expect(send).not.toHaveBeenCalled();
  });

  it('stops and sends at 30 s, and ignores the release that follows', async () => {
    const { talk, voice, send } = setup();
    await talk.press('key');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(voice.sending).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(voice.sending).toBe(true);
    talk.release('key');
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ignores slips of the finger and silence', async () => {
    const { talk, recorders, notes, send } = setup();
    for (const samples of [speech(0.2), new Float32Array(CLIP_RATE)]) {
      await talk.press('key');
      recorders.at(-1)!.samples = samples;
      talk.release('key');
      await settle();
    }
    expect(send).not.toHaveBeenCalled();
    expect(notes.map((n) => n.kind)).toEqual(['hint', 'problem']);
    expect(talk.state).toBe('idle');
  });

  it('listens to one control at a time, and only its own release ends it', async () => {
    const { talk, recorders } = setup();
    talk.toggle('menu');
    await settle();
    await talk.press('key');
    talk.release('key');
    expect(talk.heldBy).toBe('menu');
    expect(recorders).toHaveLength(1);
    talk.toggle('menu');
    expect(talk.holding).toBe(false);
  });

  it('does not wait for ever for a transcript, nor for a bridge that has gone', async () => {
    const { talk, notes, send } = setup();
    const say = async (): Promise<void> => {
      await talk.press('key');
      talk.release('key');
      await settle();
    };
    await say();
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_TIMEOUT_MS);
    expect(talk.state).toBe('idle');
    await say();
    await say();
    talk.linkLost();
    expect(talk.state).toBe('idle');
    expect(notes.map((n) => n.kind)).toEqual(['problem', 'problem']);
    send.mockResolvedValueOnce(false);
    await say();
    expect(notes.at(-1)?.text).toMatch(/not connected/);
  });
});
