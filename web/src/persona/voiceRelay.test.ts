import { describe, expect, it, vi } from 'vitest';
import type { TalkStream } from '../world/agentTalk.ts';
import { PaceError } from './paced.ts';
import { createVoiceHearer, createVoiceSender, decodeVoice, encodeVoice, HOLD_MS, type HeardMessage, type VoiceMessage } from './voiceRelay.ts';

const written = (text: string, heard: Float32Array[]): TalkStream => ({
  push: (samples) => void heard.push(samples),
  finish: async () => text,
  cancel: () => undefined,
});

/** The two pages, with what one sends handed to the other. */
function pair(allowed = true, listen?: () => TalkStream | null) {
  const said: string[][] = [];
  const heard: Float32Array[] = [];
  const answers: HeardMessage[] = [];
  const sender = createVoiceSender((message) => void hearer.hear(message));
  const hearer = createVoiceHearer({
    allowed: () => allowed,
    listen: listen ?? (() => written(' hello there ', heard)),
    say: (...what) => said.push(what),
    answer: (message) => {
      answers.push(message);
      sender.answered(message);
    },
  });
  return { sender, said, heard, answers };
}

describe('speaking to the other player’s persona', () => {
  it('carries the sound unchanged', () => {
    const samples = Float32Array.from({ length: 10_000 }, (_, i) => Math.sin(i / 7));
    const back = decodeVoice(encodeVoice([samples.subarray(0, 4000), samples.subarray(4000)]))!;
    expect(back.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i += 97) expect(back[i]).toBeCloseTo(samples[i], 3);
    expect(decodeVoice('not base64!')).toBeNull();
    expect(decodeVoice(42)).toBeNull();
  });

  it('gives the owner’s persona what their bridge wrote down, and tells the speaker', async () => {
    const { sender, said, heard } = pair();
    const stream = sender.stream('guppi', 'p1');
    const buffer = new Float32Array([0.5, -0.5]);
    stream.push(buffer);
    // The recorder goes on using its buffer.
    buffer.fill(0);
    await expect(stream.finish()).resolves.toBe('hello there');
    expect(said).toEqual([['guppi', 'p1', 'hello there']]);
    expect(heard[0][0]).toBeCloseTo(0.5, 3);
  });

  it('says why when it is gone, or nothing there can write it down', async () => {
    const no = pair(false);
    await expect(no.sender.stream('guppi', 'p1').finish()).rejects.toThrow('not there to hear you');
    const deaf = pair(true, () => null);
    const stream = deaf.sender.stream('guppi', 'p1');
    stream.push(new Float32Array(10));
    await expect(stream.finish()).rejects.toThrow('cannot write down speech');
    expect([...no.said, ...deaf.said]).toEqual([]);
  });
});

describe('a recording on its way', () => {
  it('gives their page its time to answer only once it has all of it', async () => {
    vi.useFakeTimers();
    let arrived: () => void = () => undefined;
    const sender = createVoiceSender(() => new Promise<void>((resolve) => (arrived = resolve)));
    let outcome = 'waiting';
    void sender.stream('guppi', 'p1').finish().catch((err: Error) => (outcome = err.message));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(outcome).toBe('waiting');
    arrived();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(outcome).toBe('Their page did not answer.');
    vi.useRealTimers();
  });

  it('tells the speaker why it could not be sent', async () => {
    const sender = createVoiceSender(() => Promise.reject(new Error('The connection to them is too slow for that.')));
    await expect(sender.stream('guppi', 'p1').finish()).rejects.toThrow('too slow');
  });

  it('is stopped when it is cancelled or they leave, and only two are under way at once', async () => {
    const signals: AbortSignal[] = [];
    const sender = createVoiceSender((_, signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    });
    const first = sender.stream('guppi', 'p1');
    const one = first.finish();
    const two = sender.stream('guppi', 'p1').finish();
    await expect(sender.stream('guppi', 'p1').finish()).rejects.toThrow('still on its way');
    first.cancel();
    await expect(one).rejects.toThrow('cancelled');
    sender.drop();
    await expect(two).rejects.toThrow('They left.');
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it('sends what was said to their persona again when their page is there again', async () => {
    const sent: VoiceMessage[] = [];
    let there = false;
    const sender = createVoiceSender((message) => {
      sent.push(message);
      if (!there) throw new PaceError('dropped');
    });
    const stream = sender.stream('guppi', 'p1', true);
    stream.push(new Float32Array([0.25]));
    let outcome = 'waiting';
    void stream.finish().then((text) => (outcome = text));
    await Promise.resolve();
    await Promise.resolve();
    // Their page was renewed while it was on its way, and then while it was being written down.
    there = true;
    sender.again();
    sender.again();
    await Promise.resolve();
    expect(outcome).toBe('waiting');
    expect(sent.map((m) => [m.req, m.audio])).toEqual(Array.from({ length: 3 }, () => [sent[0].req, sent[0].audio]));
    sender.answered({ t: 'heard', req: sent[0].req, text: 'hello' });
    await Promise.resolve();
    expect(outcome).toBe('hello');
  });

  it('keeps it while they are gone, but not for ever, and not what is for a text field', async () => {
    vi.useFakeTimers();
    const sent: VoiceMessage[] = [];
    const sender = createVoiceSender((message) => void sent.push(message));
    const outcomes = ['waiting', 'waiting'];
    void sender.stream('guppi', 'p1', true).finish().catch((err: Error) => (outcomes[0] = err.message));
    void sender.stream('stt:x', '').finish().catch((err: Error) => (outcomes[1] = err.message));
    await vi.advanceTimersByTimeAsync(1000);
    sender.drop();
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1000);
    expect(outcomes).toEqual(['waiting', 'They left.']);
    sender.again();
    expect(sent.map((m) => m.id)).toEqual(['guppi', 'stt:x', 'guppi']);
    sender.drop();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(outcomes[0]).toMatch(/^They left\. What you said was kept for 3 minutes/);
    vi.useRealTimers();
  });

  it('does not give the persona twice what came twice, and is busy while it writes down', async () => {
    let write: (text: string) => void = () => undefined;
    const said: string[][] = [];
    const answers: HeardMessage[] = [];
    const hearer = createVoiceHearer({
      allowed: () => true,
      listen: () => ({ push: () => undefined, finish: () => new Promise<string>((resolve) => (write = resolve)), cancel: () => undefined }),
      say: (...what) => said.push(what),
      answer: (message) => answers.push(message),
    });
    const message: VoiceMessage = { t: 'voice', req: 'vabc-1', id: 'guppi', body: 'p1', audio: encodeVoice([new Float32Array(4)]) };
    const first = hearer.hear(message);
    expect(hearer.busy).toBe(true);
    write('hello');
    await first;
    expect(hearer.busy).toBe(false);
    await hearer.hear(message);
    expect(said).toEqual([['guppi', 'p1', 'hello']]);
    expect(answers).toEqual([{ t: 'heard', req: 'vabc-1', text: 'hello' }, { t: 'heard', req: 'vabc-1', text: 'hello' }]);
  });
});
