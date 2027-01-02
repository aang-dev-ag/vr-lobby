import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIP_RATE } from '../../audio/clip.ts';
import type { ClipRecorder } from '../../audio/clipRecorder.ts';
import { AgentTalk, MAX_KEPT, RELEASE_TAIL_MS, type AgentTalkOptions, type TalkNote, type TalkStream } from './agentTalk.ts';

const speech = (sec: number): Float32Array => Float32Array.from({ length: CLIP_RATE * sec }, (_, i) => 0.3 * Math.sin(i / 5));

/** A recording at the bridge: the test says what comes of it. */
class Stream implements TalkStream {
  pushed = 0;
  cancelled = false;
  /** One for every `finish`. */
  asked: Array<{ text: (text: string) => void; fail: (code: string) => void }> = [];
  constructor(readonly onText: (text: string) => void) {}
  push(samples: Float32Array): void {
    this.pushed += samples.length;
  }
  finish(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.asked.push({ text: resolve, fail: (code) => reject(Object.assign(new Error(`It failed (${code}).`), { code })) });
    });
  }
  cancel(): void {
    this.cancelled = true;
  }
  answer(text: string): void {
    this.asked.at(-1)!.text(text);
  }
  fail(code: string): void {
    this.asked.at(-1)!.fail(code);
  }
}

function setup(over: Partial<AgentTalkOptions<string>> = {}) {
  const recorders: Array<ClipRecorder & { cancelled: boolean; samples: Float32Array; hear: (samples: Float32Array) => void }> = [];
  const streams: Stream[] = [];
  const notes: TalkNote[] = [];
  const states: string[] = [];
  const send = vi.fn((_text: string, _context: string) => true);
  const talk: AgentTalk<string> = new AgentTalk<string>({
    unavailable: () => null,
    openMic: async () => ({}) as MediaStreamTrack,
    record: async (_track, onSamples) => {
      const recorder = {
        samples: speech(1),
        cancelled: false,
        hear: onSamples,
        onEnded: null,
        stop: async () => recorder.samples,
        cancel: () => void (recorder.cancelled = true),
      };
      recorders.push(recorder);
      return recorder;
    },
    listen: (onText) => {
      const stream = new Stream(onText);
      streams.push(stream);
      return stream;
    },
    context: () => 'ball',
    send,
    onChange: (state, note) => {
      states.push(state);
      if (note) notes.push(note);
    },
    ...over,
  });
  /** One recording from press to release. */
  const say = async (): Promise<Stream> => {
    await talk.press('key');
    talk.release('key');
    await vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS);
    return streams.at(-1)!;
  };
  return { talk, recorders, streams, notes, states, send, say };
}

/** Long enough for a release to have ended the recording. */
const settle = () => vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('AgentTalk', () => {
  it('holds from the press, streams while held, and sends the text after release', async () => {
    const { talk, states, notes, send, recorders, streams } = setup();
    const pressed = talk.press('key');
    expect(talk.holding).toBe(true); // before the recorder is even there
    await pressed;
    expect(talk.state).toBe('listening');
    recorders[0].hear(speech(0.5));
    expect(streams[0].pushed).toBe(CLIP_RATE / 2);
    streams[0].onText('a red');
    talk.release('key');
    expect(talk.holding).toBe(false);
    await settle();
    expect(talk.state).toBe('waiting');
    streams[0].onText('too late to show');
    streams[0].answer(' a red ball ');
    await settle();
    expect(send.mock.calls).toEqual([['a red ball', 'ball']]);
    expect(talk.state).toBe('idle');
    expect(states).toEqual(['starting', 'listening', 'listening', 'waiting', 'idle']);
    expect(notes).toEqual([
      { kind: 'partial', text: 'a red' },
      { kind: 'heard', text: 'a red ball' },
    ]);
  });

  it('lets go on every other way out, and sends nothing', async () => {
    const outs: Array<[string, (c: ReturnType<typeof setup>) => void]> = [
      ['cancelled (tab hidden, VR ended)', ({ talk }) => talk.cancel({ kind: 'problem', text: 'x' })],
      ['microphone lost', ({ recorders }) => recorders[0].onEnded?.()],
      ['the agent turned off', ({ talk }) => talk.abandon()],
      ['live update', ({ talk }) => talk.dispose()],
    ];
    for (const [name, out] of outs) {
      const ctx = setup();
      await ctx.talk.press('key');
      out(ctx);
      expect(ctx.talk.holding, name).toBe(false);
      expect(ctx.recorders[0].cancelled, name).toBe(true);
      expect(ctx.streams[0].cancelled, name).toBe(true);
      ctx.talk.release('key');
      await settle();
      expect(ctx.send, name).not.toHaveBeenCalled();
      expect(ctx.talk.state, name).toBe('idle');
    }
  });

  it('says why when there is no microphone or no recorder, and lets go', async () => {
    const no = async (): Promise<never> => {
      throw new Error('No microphone');
    };
    for (const over of [{ openMic: no }, { record: no }]) {
      const { talk, notes } = setup(over);
      await talk.press('key');
      expect(talk.holding).toBe(false);
      expect(talk.state).toBe('idle');
      expect(notes).toEqual([{ kind: 'problem', text: 'No microphone' }]);
    }
  });

  it('does not start when the agent cannot be reached', async () => {
    const { talk, notes, recorders } = setup({ unavailable: () => 'off' });
    await talk.press('key');
    expect(talk.holding).toBe(false);
    expect(recorders).toHaveLength(0);
    expect(notes).toEqual([{ kind: 'problem', text: 'off' }]);
  });

  it('stops a recorder that turns up after the button was let go', async () => {
    const { talk, recorders, notes, send } = setup();
    const pressed = talk.press('key');
    talk.release('key');
    expect(talk.holding).toBe(false);
    await pressed;
    await settle();
    expect(recorders.every((r) => r.cancelled)).toBe(true);
    expect(notes[0].kind).toBe('hint');
    expect(send).not.toHaveBeenCalled();
  });

  it('has no limit on how long one holds', async () => {
    const { talk } = setup();
    await talk.press('key');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(talk.holding).toBe(true);
  });

  it('lets go and says so when the bridge cannot write down speech', async () => {
    const { talk, notes } = setup({ listen: () => null });
    await talk.press('key');
    expect(talk.holding).toBe(false);
    expect(notes.at(-1)?.text).toMatch(/cannot write down speech/);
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

  it('asks who the words are for with the control that was held, and says why they were not taken', async () => {
    const context = vi.fn((source: string) => source);
    const { say, send, notes } = setup({ context });
    send.mockReturnValue('Not typed: gone.' as never);
    const stream = await say();
    stream.answer('hello');
    await settle();
    expect(context).toHaveBeenCalledWith('key');
    expect(notes.at(-1)).toEqual({ kind: 'problem', text: 'Not typed: gone.' });
  });

  it('does not keep for later what is not to be sent late', async () => {
    const { talk, say, notes, send } = setup({ keep: () => false });
    const stream = await say();
    stream.fail('stt_failed');
    await settle();
    expect(talk.keptCount).toBe(0);
    expect(stream.cancelled).toBe(true);
    expect(notes.at(-1)).toEqual({ kind: 'problem', text: 'It failed (stt_failed). Nothing was sent.' });
    expect(send).not.toHaveBeenCalled();
  });

  it('goes on recording for a moment after release, so that the last word is not cut off', async () => {
    const { talk, recorders, streams, states } = setup();
    await talk.press('key');
    const stop = vi.spyOn(recorders[0], 'stop');
    talk.release('key');
    await vi.advanceTimersByTimeAsync(RELEASE_TAIL_MS - 1);
    expect(stop).not.toHaveBeenCalled();
    // The chime waits too: it would be in the recording.
    expect(states.at(-1)).toBe('listening');
    recorders[0].hear(speech(0.1));
    expect(streams[0].pushed).toBe(CLIP_RATE * 0.1);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalled();
    expect(states.at(-1)).toBe('waiting');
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

  it('sends in the order of speaking, whichever is written down first', async () => {
    const { send, say, talk } = setup();
    const first = await say();
    const second = await say();
    second.answer('two');
    await settle();
    expect(send).not.toHaveBeenCalled();
    first.answer('one');
    await settle();
    expect(send.mock.calls.map((c) => c[0])).toEqual(['one', 'two']);
    expect(talk.state).toBe('idle');
  });

  it('keeps what could not be written down, and sends it when that works again', async () => {
    const { send, say, talk, notes } = setup();
    const lost = await say();
    lost.fail('unreachable');
    await settle();
    expect(talk.state).toBe('idle');
    expect(talk.keptCount).toBe(1);
    expect(notes.at(-1)?.text).toMatch(/kept/);
    expect(lost.cancelled).toBe(false);
    talk.retry();
    expect(talk.state).toBe('waiting');
    lost.answer('still here');
    await settle();
    expect(send.mock.calls).toEqual([['still here', 'ball']]);
    expect(talk.keptCount).toBe(0);
  });

  it('tries the kept ones once another recording has come through', async () => {
    const { send, say, talk } = setup();
    const lost = await say();
    lost.fail('stt_failed');
    await settle();
    const next = await say();
    next.answer('second');
    await settle();
    expect(lost.asked).toHaveLength(2);
    lost.answer('first');
    await settle();
    expect(send.mock.calls.map((c) => c[0])).toEqual(['second', 'first']);
    expect(talk.state).toBe('idle');
  });

  it('drops the oldest of too many, and what no retry would cure', async () => {
    const { say, talk, streams } = setup();
    for (let i = 0; i <= MAX_KEPT; i++) {
      (await say()).fail('unreachable');
      await settle();
    }
    expect(talk.keptCount).toBe(MAX_KEPT);
    expect(streams[0].cancelled).toBe(true);
    const hopeless = await say();
    hopeless.fail('stt_not_configured');
    await settle();
    expect(hopeless.cancelled).toBe(true);
    expect(talk.keptCount).toBe(MAX_KEPT);
  });

  it('throws everything away when the agent is turned off, and says so', async () => {
    const { send, say, talk, notes, streams } = setup();
    (await say()).fail('unreachable');
    await settle();
    const under = await say();
    talk.abandon({ kind: 'problem', text: 'off' });
    expect(talk.state).toBe('idle');
    expect(talk.keptCount).toBe(0);
    expect(streams.every((s) => s.cancelled)).toBe(true);
    under.answer('too late');
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(notes.at(-1)).toEqual({ kind: 'problem', text: 'off' });
  });

  it('says so when there is no agent to give the text to', async () => {
    const { say, send, notes } = setup();
    send.mockReturnValueOnce(false);
    (await say()).answer('hello');
    await settle();
    expect(notes.at(-1)?.text).toMatch(/off/);
  });

  it('tells how loud the microphone is only while it records', async () => {
    const { talk, recorders } = setup();
    expect(talk.level).toBe(0);
    await talk.press('key');
    recorders[0].hear(new Float32Array(100).fill(0.5));
    expect(talk.level).toBeCloseTo(0.5);
    talk.release('key');
    expect(talk.level).toBe(0);
  });
});
