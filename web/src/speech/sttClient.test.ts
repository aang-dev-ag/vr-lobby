import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MinimalBridgePrefs, SpeechToTextPrefs } from '../minimalBridge/contracts.ts';
import { fromBase64, toBase64 } from '../minimalBridge/bytes.ts';
import { FakeStream, fakeTransport, prefs } from '../minimalBridge/fakeTransport.testhelper.ts';
import { createSpeechHost, type SpeechHostOptions } from './sttClient.ts';
import { WyomingDecoder, encodeWyoming } from './wyoming.ts';

const utf8 = (text: string): string => toBase64(new TextEncoder().encode(text));

/** Half a second of sound. */
const clip = (): Float32Array => new Float32Array(8000).fill(0.5);

function host(transport: SpeechHostOptions['transport'], stt: SpeechToTextPrefs, timing: SpeechHostOptions['timing'] = {}) {
  const settings: MinimalBridgePrefs = prefs({ stt });
  return createSpeechHost({
    transport,
    prefs: () => settings,
    play: () => Promise.resolve({ seconds: 0, from: 'nowhere', waiting: 0 }),
    timing: { partialInterval: 5, backoff: 1, ...timing },
  });
}

async function dictate(speech: ReturnType<typeof host>, seen: string[] = []): Promise<string> {
  const stream = speech.listen((text) => seen.push(text));
  if (!stream) throw new Error('cannot listen');
  stream.push(clip());
  return stream.finish();
}

afterEach(() => vi.restoreAllMocks());

const results = (transcript: string, isFinal: boolean, fromFinalize = false): string =>
  JSON.stringify({ type: 'Results', is_final: isFinal, from_finalize: fromFinalize, channel: { alternatives: [{ transcript }] } });

describe('speech to text behind a ListenStream', () => {
  it('passes a Deepgram stream on: segments, partials and the finalized rest', async () => {
    const fake = fakeTransport({
      stream: (stream) => {
        stream.onsend = (data) => {
          if (typeof data !== 'string' || !data.includes('Finalize')) return;
          stream.emit(results('hello', true));
          stream.emit(results('wor', false));
          stream.emit(results('world', true, true));
        };
      },
    });
    const seen: string[] = [];
    const speech = host(fake.transport, { protocol: 'deepgram', source: 'ws', language: 'en' });
    await expect(dictate(speech, seen)).resolves.toBe('hello world');
    expect(seen).toEqual(['hello', 'hello wor', 'hello world']);
    expect(fake.opened[0]?.query).toContain('encoding=linear16&sample_rate=16000');
    expect(fake.opened[0]?.query).toContain('language=en');
    const audio = fake.opened[0]?.stream.sent.filter((d) => typeof d !== 'string') ?? [];
    expect(audio.reduce((sum, d) => sum + d.length, 0)).toBe(16_000);
  });

  it('asks a Deepgram server that does not answer Finalize to close, and keeps its partial', async () => {
    const fake = fakeTransport({
      stream: (stream) => {
        stream.onsend = (data) => {
          if (typeof data === 'string' && data.includes('Finalize')) stream.emit(results('half', false));
          if (typeof data === 'string' && data.includes('CloseStream')) stream.onclose?.(1000);
        };
      },
    });
    await expect(dictate(host(fake.transport, { protocol: 'deepgram', source: 'ws' }, { flush: 5 }))).resolves.toBe('half');
  });

  it('sends OpenAI Realtime 24 kHz sound and reads its transcript', async () => {
    const fake = fakeTransport({
      stream: (stream) => {
        stream.onsend = (data) => {
          if (typeof data !== 'string' || !data.includes('"input_audio_buffer.commit"')) return;
          stream.emit(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta: 'good' }));
          stream.emit(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'good day' }));
        };
      },
    });
    const seen: string[] = [];
    await expect(dictate(host(fake.transport, { protocol: 'openai-realtime', source: 'ws', model: 'm' }), seen)).resolves.toBe('good day');
    const sent = (fake.opened[0]!.stream.sent as string[]).map((d) => JSON.parse(d) as { type: string; audio?: string });
    expect(sent.map((m) => m.type)).toEqual(['session.update', 'input_audio_buffer.append', 'input_audio_buffer.commit']);
    // 8000 samples at 16 kHz are 12000 at 24 kHz, two bytes each.
    expect(fromBase64(sent[1]?.audio ?? '').length).toBeGreaterThan(23_990);
    expect(seen).toContain('good');
  });

  it('uploads a WAV for OpenAI batch, trying a busy server again', async () => {
    let calls = 0;
    const fake = fakeTransport({
      request: () => (++calls === 1 ? { ok: true, status: 400 } : { ok: true, status: 200, body_b64: utf8('{"text":"batch text"}') }),
    });
    const speech = host(fake.transport, { protocol: 'openai-batch', source: 'http', model: 'whisper-1' });
    await expect(dictate(speech)).resolves.toBe('batch text');
    expect(calls).toBe(2);
    const request = fake.requests[0] as unknown as { headers: Array<{ value: string }>; body_b64: string };
    expect(request.headers[0]?.value).toMatch(/^multipart\/form-data; boundary=/);
    const body = new TextDecoder('latin1').decode(fromBase64(request.body_b64));
    expect(body).toContain('whisper-1');
    expect(body).toContain('RIFF');
  });

  it('previews a batch recording while it grows', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, status: 200, body_b64: utf8('{"text":"so far"}') }) });
    const speech = host(fake.transport, { protocol: 'openai-batch', source: 'http' });
    const seen: string[] = [];
    const stream = speech.listen((text) => seen.push(text));
    stream?.push(clip());
    await vi.waitFor(() => expect(seen).toContain('so far'));
    await expect(stream?.finish()).resolves.toBe('so far');
  });

  it('speaks Wyoming over a tcp stream, in whatever pieces the answer comes', async () => {
    const fake = fakeTransport({
      stream: (stream) => {
        const decoder = new WyomingDecoder();
        stream.onsend = (data) => {
          if (!decoder.push(data as Uint8Array).some((e) => e.type === 'audio-stop')) return;
          const answer = [...encodeWyoming('transcript-chunk', { text: 'wy' }), ...encodeWyoming('transcript', { text: 'wyoming' })];
          stream.emit(new Uint8Array(answer.slice(0, 11)));
          stream.emit(new Uint8Array(answer.slice(11)));
        };
      },
    });
    const seen: string[] = [];
    await expect(dictate(host(fake.transport, { protocol: 'wyoming', source: 'tcp', language: 'cs' }), seen)).resolves.toBe('wyoming');
    expect(seen).toContain('wy');
    const events = new WyomingDecoder().push(Uint8Array.from((fake.opened[0]!.stream.sent as Uint8Array[]).flatMap((d) => [...d])));
    expect(events.map((e) => e.type)).toEqual(['transcribe', 'audio-start', 'audio-chunk', 'audio-stop']);
    expect(events[0]?.data).toEqual({ language: 'cs' });
  });

  it('runs a program on the recording', async () => {
    const fake = fakeTransport({ request: () => ({ ok: true, stdout_b64: utf8(' from the program \n') }) });
    await expect(dictate(host(fake.transport, { protocol: 'oneshot-file', source: 'cli' }))).resolves.toBe('from the program');
    expect(fake.requests[0]).toMatchObject({ type: 'exec.run', id: 'cli' });
  });

  it('sends the recording again after a lost server, so that nothing is lost', async () => {
    let attempts = 0;
    const fake = fakeTransport({
      stream: (stream: FakeStream) => {
        const attempt = ++attempts;
        stream.onsend = (data) => {
          if (typeof data !== 'string' || !data.includes('Finalize')) return;
          if (attempt === 1) stream.onclose?.(1006);
          else stream.emit(results('again', true, true));
        };
      },
    });
    await expect(dictate(host(fake.transport, { protocol: 'deepgram', source: 'ws' }))).resolves.toBe('again');
    expect(fake.opened[1]?.stream.sent.filter((d) => typeof d !== 'string').length).toBeGreaterThan(0);
  });

  it('cannot listen without a backend that the manifest has', () => {
    const fake = fakeTransport();
    expect(host(fake.transport, { protocol: 'wyoming', source: 'ws' }).canListen).toBe(false);
    expect(host(fake.transport, { protocol: 'wyoming', source: 'tcp' }).canListen).toBe(true);
    fake.state.state = 'connecting';
    expect(host(fake.transport, { protocol: 'wyoming', source: 'tcp' }).listen()).toBeNull();
  });
});
