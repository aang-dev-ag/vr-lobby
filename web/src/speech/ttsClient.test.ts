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

afterEach(() => vi.restoreAllMocks());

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
});
