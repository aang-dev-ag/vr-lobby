import { describe, expect, it } from 'vitest';
import type { TalkStream } from '../world/agentTalk.ts';
import { createVoiceHearer, createVoiceSender, decodeVoice, encodeVoice, type HeardMessage } from './voiceRelay.ts';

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

  it('says why when it may not, or nothing there can write it down', async () => {
    const no = pair(false);
    await expect(no.sender.stream('guppi', 'p1').finish()).rejects.toThrow('have not allowed');
    const deaf = pair(true, () => null);
    const stream = deaf.sender.stream('guppi', 'p1');
    stream.push(new Float32Array(10));
    await expect(stream.finish()).rejects.toThrow('cannot write down speech');
    expect([...no.said, ...deaf.said]).toEqual([]);
  });
});
