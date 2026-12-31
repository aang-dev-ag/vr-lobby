import { describe, expect, it, vi } from 'vitest';
import type { TalkStream } from '../world/agentTalk.ts';
import { PaceError } from './paced.ts';
import { createVoiceHearer, createVoiceSender, decodeVoice, encodeVoice, HOLD_MS, PART_IDLE_MS, PART_SAMPLES, type HeardMessage, type VoiceMessage, type VoicePartMessage } from './voiceRelay.ts';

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

/**
 * The two pages where the owner's takes parts. `lose`: parts that do not get there. `line`: how a part leaves;
 * without it, at once.
 */
function livePair(lose: (message: VoicePartMessage) => boolean = () => false, line?: (message: VoicePartMessage) => Promise<void>) {
  const said: string[][] = [];
  const answers: HeardMessage[] = [];
  const wholes: VoiceMessage[] = [];
  const parts: VoicePartMessage[] = [];
  /** What the owner's bridge has of each recording, and whether it was thrown away. */
  const streams: Array<{ samples: number; cancelled: boolean; finished: boolean }> = [];
  let allowed = true;
  let write: Promise<void> = Promise.resolve();
  const makeHearer = () =>
    createVoiceHearer({
      allowed: () => allowed,
      listen: () => {
        const stream = { samples: 0, cancelled: false, finished: false };
        streams.push(stream);
        return {
          push: (samples) => void (stream.samples += samples.length),
          finish: async () => {
            await write;
            stream.finished = true;
            return `heard ${stream.samples}`;
          },
          cancel: () => void (stream.cancelled = true),
        };
      },
      say: (...what) => said.push(what),
      answer: (message) => {
        answers.push(message);
        sender.answered(message);
      },
    });
  let hearer = makeHearer();
  const deliver = (message: VoicePartMessage): void => {
    parts.push(message);
    if (!lose(message)) hearer.part(message);
  };
  const sender = createVoiceSender(
    (message) => {
      wholes.push(message);
      void hearer.hear(message);
    },
    () => ({ send: (message) => (line ? line(message).then(() => deliver(message)) : Promise.resolve(deliver(message))) }),
  );
  return {
    sender,
    said,
    answers,
    wholes,
    parts,
    streams,
    get hearer() {
      return hearer;
    },
    /** The owner's page is a new one, which knows nothing. */
    renew: () => (hearer = makeHearer()),
    revoke: () => (allowed = false),
    /** Writing down takes until this is called. */
    slowly: (): (() => void) => {
      let end: () => void = () => undefined;
      write = new Promise<void>((resolve) => (end = resolve));
      return end;
    },
  };
}

/** `seconds` of sound, handed over in pieces as a recorder does. */
function speak(stream: TalkStream, seconds: number, piece = 1365): void {
  const samples = Float32Array.from({ length: Math.round(seconds * 16_000) }, (_, i) => Math.sin(i / 9) / 2);
  for (let at = 0; at < samples.length; at += piece) stream.push(samples.subarray(at, at + piece));
}

describe('speaking to the other player’s persona while they hear it', () => {
  it('sends it in small parts in order as it is spoken, and gives the persona all of it once when the control is let go', async () => {
    const { sender, said, parts, wholes, streams, hearer } = livePair();
    const stream = sender.stream('guppi', 'p1', true);
    speak(stream, 5.1);
    // Still held: their bridge has all but what is less than a part, the persona has nothing, and it shows.
    expect(parts.map((p) => p.n)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(parts.every((p) => decodeVoice(p.audio)!.length === PART_SAMPLES && p.end === undefined && JSON.stringify(p).length < 20 * 1024)).toBe(true);
    expect(streams[0]!.samples).toBe(20 * PART_SAMPLES);
    expect(said).toEqual([]);
    expect([hearer.busy, hearer.spokenTo]).toEqual([true, 'p1']);
    await expect(stream.finish()).resolves.toBe('heard 81600');
    expect(parts.at(-1)).toMatchObject({ n: 20, end: 'said' });
    expect(said).toEqual([['guppi', 'p1', 'heard 81600']]);
    expect(wholes).toEqual([]);
    expect([hearer.busy, hearer.spokenTo]).toEqual([false, null]);
    // Thrown away after it ended does nothing more.
    stream.cancel();
    expect(parts).toHaveLength(21);
  });

  it('sends one that is shorter than a part, and one that ends on a part, with an empty last part', async () => {
    const { sender, said, parts } = livePair();
    const short = sender.stream('guppi', 'p1');
    speak(short, 0.1);
    expect(parts).toEqual([]);
    await expect(short.finish()).resolves.toBe('heard 1600');
    const even = sender.stream('guppi', 'p1');
    speak(even, 0.5, 4000);
    await expect(even.finish()).resolves.toBe('heard 8000');
    expect(parts.map((p) => [p.n, p.audio === '', p.end])).toEqual([[0, false, 'said'], [0, false, undefined], [1, false, undefined], [2, true, 'said']]);
    expect(said.map((s) => s[2])).toEqual(['heard 1600', 'heard 8000']);
  });

  it('is let go of on the owner’s page when it is cancelled, and nothing is given to the persona', async () => {
    const { sender, said, parts, streams, hearer, answers } = livePair();
    const stream = sender.stream('guppi', 'p1');
    speak(stream, 1);
    stream.cancel();
    stream.cancel();
    expect(parts.filter((p) => p.end === 'dropped')).toHaveLength(1);
    expect([hearer.busy, hearer.spokenTo, streams[0]!.cancelled]).toEqual([false, null, true]);
    // More of it, as from a recorder that has not stopped yet, goes nowhere.
    speak(stream, 1);
    expect(parts).toHaveLength(5);
    expect([said, answers]).toEqual([[], []]);
  });

  it('is cancelled while it is written down, and is not given to the persona', async () => {
    const pair = livePair();
    const written = pair.slowly();
    const stream = pair.sender.stream('guppi', 'p1');
    speak(stream, 1);
    const text = stream.finish();
    await Promise.resolve();
    stream.cancel();
    await expect(text).rejects.toThrow('cancelled');
    written();
    await new Promise((resolve) => setTimeout(resolve));
    expect([pair.said, pair.answers, pair.hearer.busy]).toEqual([[], [], false]);
  });

  it('goes whole after all when a part did not get there, and is given to the persona once', async () => {
    const { sender, said, wholes, streams, answers } = livePair((message) => message.n === 2);
    const stream = sender.stream('guppi', 'p1', true);
    speak(stream, 2);
    // The half of it is thrown away the moment the gap shows.
    expect(streams[0]).toMatchObject({ samples: 2 * PART_SAMPLES, cancelled: true });
    await expect(stream.finish()).resolves.toBe('heard 32000');
    expect(answers[0]).toMatchObject({ again: true });
    expect(wholes).toHaveLength(1);
    expect(decodeVoice(wholes[0]!.audio)!.length).toBe(32_000);
    expect(streams.map((s) => s.finished)).toEqual([false, true]);
    expect(said).toEqual([['guppi', 'p1', 'heard 32000']]);
  });

  it('goes whole when the owner’s page was renewed while it was spoken', async () => {
    const pair = livePair();
    const stream = pair.sender.stream('guppi', 'p1', true);
    speak(stream, 1);
    pair.renew();
    speak(stream, 1);
    // The new page has nothing of its beginning, so it takes none of it.
    expect(pair.hearer.busy).toBe(false);
    await expect(stream.finish()).resolves.toBe('heard 32000');
    expect(pair.wholes).toHaveLength(1);
    expect(pair.said).toEqual([['guppi', 'p1', 'heard 32000']]);
  });

  it('goes whole when the way for its parts failed, and waits for their page as a whole one does', async () => {
    let there = true;
    const pair = livePair(undefined, () => (there ? Promise.resolve() : Promise.reject(new PaceError('dropped'))));
    const stream = pair.sender.stream('guppi', 'p1', true);
    speak(stream, 1);
    await Promise.resolve();
    there = false;
    speak(stream, 1);
    await new Promise((resolve) => setTimeout(resolve));
    const sent = pair.parts.length;
    speak(stream, 1);
    // Nothing follows a part that did not leave.
    expect(pair.parts).toHaveLength(sent);
    await expect(stream.finish()).resolves.toBe('heard 48000');
    expect(pair.wholes).toHaveLength(1);
    expect(pair.said).toEqual([['guppi', 'p1', 'heard 48000']]);
    expect(pair.streams[0]!.cancelled).toBe(true);
  });

  it('is sent whole, after the control is let go, to a page that takes no parts', async () => {
    const wholes: VoiceMessage[] = [];
    const sender = createVoiceSender((message) => void wholes.push(message), () => null);
    const stream = sender.stream('guppi', 'p1');
    speak(stream, 2);
    expect(wholes).toEqual([]);
    void stream.finish().catch(() => undefined);
    await Promise.resolve();
    expect(wholes.map((m) => [m.t, decodeVoice(m.audio)!.length])).toEqual([['voice', 32_000]]);
    stream.cancel();
    expect(wholes).toHaveLength(1);
  });

  it('is written down once when the whole of it comes while its parts are written down', async () => {
    const pair = livePair();
    const written = pair.slowly();
    const stream = pair.sender.stream('guppi', 'p1', true);
    speak(stream, 1);
    const text = stream.finish();
    await Promise.resolve();
    expect(pair.hearer.busy).toBe(true);
    // Their page is there again, as far as the speaker's page can tell.
    pair.sender.again();
    written();
    await expect(text).resolves.toBe('heard 16000');
    expect(pair.streams.map((s) => [s.cancelled, s.finished])).toEqual([[true, true], [true, true]]);
    expect(pair.said).toEqual([['guppi', 'p1', 'heard 16000']]);
    expect(pair.answers.filter((a) => a.text !== undefined)).toHaveLength(1);
  });

  it('is let go of when its parts stop coming, as when the speaker’s page was reloaded, and when that page is new', async () => {
    vi.useFakeTimers();
    const pair = livePair();
    speak(pair.sender.stream('guppi', 'p1'), 1);
    await vi.advanceTimersByTimeAsync(PART_IDLE_MS - 1);
    expect(pair.hearer.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect([pair.hearer.busy, pair.hearer.spokenTo, pair.streams[0]!.cancelled]).toEqual([false, null, true]);
    speak(pair.sender.stream('guppi', 'p2'), 1);
    expect(pair.hearer.spokenTo).toBe('p2');
    pair.hearer.renewed();
    expect([pair.hearer.busy, pair.hearer.spokenTo]).toEqual([false, null]);
    expect(pair.said).toEqual([]);
    vi.useRealTimers();
  });

  it('says why at the end when the persona is gone, is not there any more, or it was too long, and takes no sound for it', async () => {
    const gone = livePair();
    gone.revoke();
    const refused = gone.sender.stream('guppi', 'p1', true);
    speak(refused, 1);
    expect([gone.streams, gone.hearer.busy, gone.hearer.spokenTo]).toEqual([[], false, null]);
    await expect(refused.finish()).rejects.toThrow('not there to hear you');
    expect(gone.wholes).toEqual([]);

    const later = livePair();
    const stream = later.sender.stream('guppi', 'p1');
    speak(stream, 1);
    later.revoke();
    await expect(stream.finish()).rejects.toThrow('not there to hear you');
    expect(later.said).toEqual([]);

    const long = livePair();
    const endless = long.sender.stream('guppi', 'p1');
    speak(endless, 121, 16_000);
    expect([long.hearer.busy, long.parts.at(-1)!.end]).toEqual([false, 'dropped']);
    await expect(endless.finish()).rejects.toThrow('too long');
    expect(long.said).toEqual([]);
  });

  it('takes no part that is out of place or unreadable, and none for one it has answered', () => {
    const pair = livePair();
    const part = (n: number, extra: Partial<VoicePartMessage> = {}): VoicePartMessage => ({ t: 'voice-part', req: 'vx-1', id: 'guppi', body: 'p1', n, audio: encodeVoice([new Float32Array(100)]), ...extra });
    // No beginning: nothing is opened, and at its end the whole is asked for.
    pair.hearer.part(part(3));
    pair.hearer.part(part(4, { end: 'said' }));
    expect(pair.streams).toEqual([]);
    expect(pair.answers).toEqual([{ t: 'heard', req: 'vx-1', error: 'The recording did not arrive whole.', again: true }]);
    pair.hearer.part(part(0, { req: 'vx-2' }));
    pair.hearer.part(part(1, { req: 'vx-2', audio: 'not base64!' }));
    expect(pair.streams[0]!.cancelled).toBe(true);
    pair.hearer.part({ ...part(0), n: 0.5 });
    pair.hearer.part({ ...part(0), req: 7 as unknown as string });
    expect(pair.streams).toHaveLength(1);
  });
});
