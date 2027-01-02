import { describe, expect, it } from 'vitest';
import { fromBase64 } from '../minimalBridge/bytes.ts';
import { createSpeechDsp, type DspWorker } from './dsp.ts';
import { INPUT_RATE, LinearResampler, createDspHandler, cutPoint, encodeWav, endsInPause, multipartBody } from './sttWorker.ts';

/** `seconds` of a tone loud enough to be speech. */
const tone = (seconds: number): number[] => Array.from({ length: seconds * INPUT_RATE }, (_, i) => (i % 2 ? 8000 : -8000));
const quiet = (seconds: number): number[] => new Array<number>(seconds * INPUT_RATE).fill(0);

describe('resampling to 24 kHz', () => {
  it('draws straight lines between samples', () => {
    expect([...new LinearResampler().push(Int16Array.from([0, 300, 600, 900]))]).toEqual([0, 200, 400, 600, 800]);
  });

  it('gives the same however the sound is cut', () => {
    const input = Int16Array.from({ length: 1000 }, (_, i) => Math.round(Math.sin(i / 9) * 10000));
    const whole = [...new LinearResampler().push(input)];
    const resampler = new LinearResampler();
    const pieces: number[] = [];
    for (let at = 0; at < input.length; at += 7) pieces.push(...resampler.push(input.subarray(at, at + 7)));
    expect(pieces).toEqual(whole);
    expect(Math.abs(whole.length - 1500)).toBeLessThanOrEqual(1);
  });
});

describe('WAV and pauses', () => {
  it('writes a PCM16 mono WAV', () => {
    const wav = encodeWav(Int16Array.from([1, -1]));
    const view = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF');
    expect([view.getUint32(4, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(40, true)]).toEqual([40, 1, 16000, 4]);
    expect([view.getInt16(44, true), view.getInt16(46, true)]).toEqual([1, -1]);
  });

  it('knows a pause and cuts in the middle of the last one', () => {
    expect(endsInPause(Int16Array.from([...tone(1), ...quiet(1)]))).toBe(true);
    expect(endsInPause(Int16Array.from(tone(1)))).toBe(false);
    const samples = Int16Array.from([...tone(6), ...quiet(1), ...tone(3)]);
    const cut = cutPoint(samples, 5 * INPUT_RATE, samples.length, false) ?? 0;
    expect(cut).toBeGreaterThan(6 * INPUT_RATE);
    expect(cut).toBeLessThan(7 * INPUT_RATE);
    expect(cutPoint(Int16Array.from(tone(8)), 0, 8 * INPUT_RATE, false)).toBeNull();
    expect(cutPoint(Int16Array.from(tone(8)), 0, 8 * INPUT_RATE, true)).toBeGreaterThanOrEqual(4 * INPUT_RATE);
  });

  it('puts the file and the fields in a multipart body', () => {
    const body = new TextDecoder().decode(multipartBody([['model', 'whisper']], new Uint8Array([65]), 'b'));
    expect(body).toContain('name="model"\r\n\r\nwhisper\r\n');
    expect(body).toContain('filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\nA\r\n--b--');
  });
});

describe('the speech worker', () => {
  it('is asked by id and answers', async () => {
    const handle = createDspHandler();
    const worker: DspWorker = {
      onmessage: null,
      onerror: null,
      postMessage(message) {
        const { id, request } = message as { id: number; request: Parameters<typeof handle>[0] };
        queueMicrotask(() => worker.onmessage?.({ data: { id, result: handle(request) } }));
      },
      terminate() {},
    };
    const dsp = createSpeechDsp(() => worker);
    const wav = await dsp.run({ op: 'wav', samples: Int16Array.from([5]) });
    expect(fromBase64(wav).length).toBe(46);
    const hanging = createSpeechDsp(() => ({ ...worker, postMessage() {} }));
    const waiting = hanging.run({ op: 'drop', stream: 'a' });
    hanging.dispose();
    await expect(waiting).rejects.toThrow('stopped');
  });
});
