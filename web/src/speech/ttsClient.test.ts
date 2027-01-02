import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageOps } from '../agents/agentLink.ts';
import type { TextToSpeechPrefs } from '../minimalBridge/contracts.ts';
import { fromBase64, toBase64 } from '../shared/bytes.ts';
import { wrapWav } from './sounds.ts';
import { createSpeechDsp } from './dsp.ts';
import { fakeTransport, prefs } from '../minimalBridge/fakeTransport.testhelper.ts';
import { checkedSound, createSpeaker, NO_VOICE, type SpeakerOptions } from './ttsClient.ts';
import { WyomingDecoder, encodeWyoming } from './wyoming.ts';

const WAV = toBase64(wrapWav(22_050, 2, 1, new Uint8Array([1, 2, 3, 4])));
const AGENT = { id: 'a', name: 'Ada' };

function speaker(transport: SpeakerOptions['transport'], tts: TextToSpeechPrefs) {
  const played: Array<PageOps['speak']['args']> = [];
  const settings = prefs({ tts });
  const made = createSpeaker({
    transport,
    dsp: createSpeechDsp(() => null),
    prefs: () => settings,
    play: (args) => {
      played.push(args);
      return Promise.resolve({ seconds: 0, from: 'body', waiting: 0 });
    },
  });
  return { ...made, played };
}

const openai: TextToSpeechPrefs = { protocol: 'openai-http', source: 'http', voice: 'usual', model: 'tts' };
const sentBody = (frame: unknown): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(fromBase64((frame as { body_b64: string }).body_b64))) as Record<string, unknown>;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('text to speech', () => {
  it('says an answer sentence by sentence through an OpenAI server, in the chosen voice', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    const voices = speaker(fake.transport, openai);
    await voices.speak('**One.** Two.', { agent: AGENT, convo: 'c1' });
    expect(fake.requests.map(sentBody)).toEqual([
      { input: 'One.', response_format: 'wav', model: 'tts', voice: 'usual' },
      { input: 'Two.', response_format: 'wav', model: 'tts', voice: 'usual' },
    ]);
    expect(voices.played).toEqual([
      { audio_b64: WAV, mime: 'audio/wav', agent: AGENT, convo: 'c1' },
      { audio_b64: WAV, mime: 'audio/wav', agent: AGENT, convo: 'c1' },
    ]);
  });

  it('spells for the voice the words it would say wrong', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    await speaker(fake.transport, openai).speak('GUPPI reads JSON');
    expect(fake.requests.map(sentBody)).toMatchObject([{ input: 'Guppy reads Jason' }]);
  });

  it('wraps the sound of a Wyoming server in a WAV', async () => {
    const fake = fakeTransport({
      stream: (stream) => {
        stream.onsend = (data) => {
          expect(new WyomingDecoder().push(data as Uint8Array)[0]?.data).toEqual({ text: 'Hi', voice: { name: 'usual' } });
          const format = { rate: 22_050, width: 2, channels: 1 };
          stream.emit(encodeWyoming('audio-start', format));
          stream.emit(encodeWyoming('audio-chunk', format, new Uint8Array([1, 2, 3, 4])));
          stream.emit(encodeWyoming('audio-stop'));
        };
      },
    });
    const voices = speaker(fake.transport, { protocol: 'wyoming', source: 'tcp', voice: 'usual' });
    await voices.speak('Hi');
    expect(voices.played).toEqual([{ audio_b64: WAV, mime: 'audio/wav' }]);
  });

  it('gives a program the words on its input and takes its file', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, output_file_b64: WAV }) });
    const voices = speaker(fake.transport, { protocol: 'oneshot-file', source: 'cli', voice: 'not a name!' });
    await voices.speak('Hello');
    expect(fake.requests[0]).toMatchObject({ type: 'exec.run', stdin_b64: toBase64(new TextEncoder().encode('Hello\n')) });
    expect(fake.requests[0]).not.toHaveProperty('placeholders');
    expect(voices.played).toHaveLength(1);
  });

  it('only logs a voice that fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeTransport({ request: () => ({ ok: true, status: 404, body_b64: toBase64(new TextEncoder().encode('no such voice')) }) });
    const voices = speaker(fake.transport, openai);
    await voices.speak('Hello');
    expect(voices.played).toEqual([]);
    expect(String(warn.mock.calls[0]?.[1])).toContain('no such voice');
  });

  it('tells the player why something was not spoken: the voice failed, or none is chosen', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeTransport({ request: () => ({ ok: true, status: 404, body_b64: toBase64(new TextEncoder().encode('no such voice')) }) });
    const told: Array<[string, unknown]> = [];
    const play = (): Promise<PageOps['speak']['result']> => Promise.resolve({ seconds: 0, from: 'body', waiting: 0 });
    const about = { agent: AGENT, convo: 'c1' };
    const failing = prefs({ tts: openai });
    await createSpeaker({ transport: fake.transport, dsp: createSpeechDsp(() => null), prefs: () => failing, play, unspoken: (why, of) => told.push([why, of]) }).speak('Hello', about);
    expect(told).toHaveLength(1);
    expect(told[0]![0]).toContain('“http” failed');
    expect(told[0]![0]).toContain('no such voice');
    expect(told[0]![1]).toEqual(about);
    const none = prefs({});
    await createSpeaker({ transport: fake.transport, dsp: createSpeechDsp(() => null), prefs: () => none, play, unspoken: (why, of) => told.push([why, of]) }).speak('Hello', about);
    expect(told[1]).toEqual([NO_VOICE, about]);
  });

  it('keeps only a few answers waiting, and plays nothing after a stop', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    const voices = speaker(fake.transport, openai);
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map((word) => voices.speak(word)));
    // The first is being made; of those behind it the oldest went.
    expect(fake.requests.map(sentBody).map((b) => b['input'])).toEqual(['a', 'c', 'd', 'e']);
    voices.played.length = 0;
    const said = voices.speak('Stop me.');
    voices.stop();
    await said;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(voices.played).toEqual([]);
  });

  it('corrects the lengths a streaming server leaves open and refuses what is no sound', () => {
    const streamed = wrapWav(22_050, 2, 1, new Uint8Array(6000));
    new DataView(streamed.buffer).setUint32(4, 0xffffffff, true);
    new DataView(streamed.buffer).setUint32(40, 0xffffffff, true);
    const fixed = new DataView(fromBase64(checkedSound(toBase64(streamed)).audio_b64).buffer);
    expect([fixed.getUint32(4, true), fixed.getUint32(40, true), fixed.byteLength]).toEqual([6036, 6000, 6044]);
    expect(() => checkedSound(toBase64(new TextEncoder().encode('<html>')))).toThrow('not a WAV');
    expect(() => checkedSound('')).toThrow('no sound');
  });

  it('sends separate sequential requests for multi-chunk replies over 150 chars', async () => {
    const reply =
      'Status report complete. All primary solar arrays are aligned and generating steady power across every sector. ' +
      'Coolant loops remain balanced within nominal tolerances after the minor repair earlier today. ' +
      'Backup communications are tested, verified, and standing by for your next instruction.';
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    const voices = speaker(fake.transport, openai);
    await voices.speak(reply, { agent: AGENT, convo: 'c1' });
    const inputs = fake.requests.map(sentBody).map((b) => b['input']);
    expect(inputs).toHaveLength(4);
    expect(inputs[0]).toBe('Status report complete.');
    expect(inputs.join(' ')).toBe(reply);
    expect(voices.played).toHaveLength(4);
  });

  it('supports custom chunk producers with usual fallback, skip on null, and per-speaker stop', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    const voices = speaker(fake.transport, openai);
    const seen: string[] = [];
    await voices.answer({ agent: AGENT, convo: 'c1' }).say(
      ['Own.', 'Skip.', 'Fallback.'],
      undefined,
      async (words) => {
        seen.push(words);
        if (words === 'Skip.') return null;
        if (words === 'Fallback.') return 'usual';
        return { audio_b64: WAV, mime: 'audio/wav' };
      },
    );
    expect(seen).toEqual(['Own.', 'Skip.', 'Fallback.']);
    expect(fake.requests.map(sentBody).map((b) => b['input'])).toEqual(['Fallback.']);
    expect(voices.played).toHaveLength(2);

    let releaseFirst = (): void => {};
    const produced: string[] = [];
    const pending = voices.answer({ agent: AGENT, convo: 'c1' }).say(
      ['First.', 'Second.'],
      undefined,
      async (words) => {
        produced.push(words);
        if (words === 'First.') {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { audio_b64: WAV, mime: 'audio/wav' };
      },
    );
    voices.stop('c1');
    releaseFirst();
    await pending;
    expect(produced).toEqual(['First.']);
    expect(voices.played).toHaveLength(2);
  });

  it('starts long next chunks immediately and pauses before short chunks with long playback headroom', async () => {
    vi.useFakeTimers();
    const durations = [1.5, 10.0, 1.5];
    const requested: string[] = [];
    const played: number[] = [];
    const fake = fakeTransport({
      request: (frame) => {
        requested.push(String(sentBody(frame)['input']));
        return { ok: true, status: 200, body_b64: WAV };
      },
    });
    const settings = prefs({ tts: openai });
    const voices = createSpeaker({
      transport: fake.transport,
      dsp: createSpeechDsp(() => null),
      prefs: () => settings,
      play: () => {
        const seconds = durations[played.length] ?? 0;
        played.push(seconds);
        return Promise.resolve({ seconds, from: 'body', waiting: 0 });
      },
    });
    const second =
      'Telemetry confirms clean signal across all primary channels in this sector with backup reserves standing by.';
    const done = voices.answer({ agent: AGENT, convo: 'c1' }).say(['Short sentence.', second, 'Final short closing.']);
    await vi.advanceTimersByTimeAsync(0);
    // Chunk 1 (1.5 s) -> chunk 2 (107 chars) must start immediately; chunk 3 waits while 10 s plays.
    expect(requested).toEqual(['Short sentence.', second]);
    expect(played).toEqual([1.5, 10.0]);
    voices.stop('c1');
    await done;
    expect(requested).toEqual(['Short sentence.', second]);
  });

  it('makes what another has to say in the pauses of an answer, and all a persona says in its own voice', async () => {
    vi.useFakeTimers();
    const made: string[] = [];
    const settings = prefs({ tts: openai });
    const voices = createSpeaker({
      transport: fakeTransport().transport,
      dsp: createSpeechDsp(() => null),
      prefs: () => settings,
      play: () => Promise.resolve({ seconds: 20, from: 'body', waiting: 0 }),
    });
    const own = (words: string): Promise<{ audio_b64: string; mime: string }> => {
      made.push(words);
      return Promise.resolve({ audio_b64: WAV, mime: 'audio/wav' });
    };
    void voices.answer({ convo: 'c1' }).say(['A long story.', 'Its end.'], undefined, own);
    await vi.advanceTimersByTimeAsync(0);
    expect(made).toEqual(['A long story.']);
    void voices.answer({ convo: 'c2' }).say(['On it!'], undefined, own);
    await vi.advanceTimersByTimeAsync(0);
    expect(made).toEqual(['A long story.', 'On it!']);
    for (const line of ['1.', '2.', '3.', '4.', '5.']) void voices.answer({ convo: 'c1' }).say([line], undefined, own);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(made.slice(2)).toEqual(['Its end.', '1.', '2.', '3.', '4.', '5.']);
  });

  it('says nothing more of an answer after a stop or once it is dropped', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: WAV }) });
    const voices = speaker(fake.transport, openai);
    const quiet = voices.answer({ convo: 'c1' });
    await quiet.say(['One.']);
    voices.stop();
    await quiet.say(['Two.']);
    const off = voices.answer({ convo: 'c1' });
    const saying = off.say(['Three.', 'Four.']);
    off.drop();
    await saying;
    await voices.answer({ convo: 'c1' }).say(['Five.']);
    expect(voices.played).toHaveLength(2);
    expect(fake.requests.map(sentBody).map((b) => b['input'])).not.toContain('Four.');
  });
});
