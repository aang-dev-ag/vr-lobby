import { describe, expect, it } from 'vitest';
import { WYOMING_MAX_LINE, WyomingDecoder, encodeWyoming } from './wyoming.ts';

const encoder = new TextEncoder();

describe('Wyoming framing', () => {
  const stream = new Uint8Array([
    ...encodeWyoming('audio-start', { rate: 16000 }),
    ...encodeWyoming('audio-chunk', { width: 2 }, new Uint8Array([1, 10, 3, 4])),
    ...encodeWyoming('audio-stop'),
  ]);

  it('reads the same events however the stream is cut', () => {
    for (const size of [1, 2, 3, 7, 40, stream.length]) {
      const decoder = new WyomingDecoder();
      const events = [];
      for (let at = 0; at < stream.length; at += size) events.push(...decoder.push(stream.slice(at, at + size)));
      expect(events.map((e) => e.type)).toEqual(['audio-start', 'audio-chunk', 'audio-stop']);
      expect(events[0]?.data).toEqual({ rate: 16000 });
      expect([...(events[1]?.payload ?? [])]).toEqual([1, 10, 3, 4]);
      expect(events[2]?.payload.length).toBe(0);
    }
  });

  it('takes data in the header line, as other servers write it', () => {
    const events = new WyomingDecoder().push(encoder.encode('{"type":"transcript","data":{"text":"hi"}}\n'));
    expect(events).toEqual([{ type: 'transcript', data: { text: 'hi' }, payload: new Uint8Array(0) }]);
  });

  it('holds a payload larger than its first buffer', () => {
    const payload = new Uint8Array(100_000).fill(7);
    const decoder = new WyomingDecoder();
    const bytes = encodeWyoming('audio-chunk', {}, payload);
    expect(decoder.push(bytes.slice(0, 50_000))).toEqual([]);
    expect(decoder.push(bytes.slice(50_000))[0]?.payload).toEqual(payload);
  });

  it('refuses what is too large or no JSON', () => {
    expect(() => new WyomingDecoder().push(encoder.encode('{"type":"x","payload_length":99999999}\n'))).toThrow('too large');
    expect(() => new WyomingDecoder().push(new Uint8Array(WYOMING_MAX_LINE).fill(97))).toThrow('too long');
    expect(() => new WyomingDecoder().push(encoder.encode('not json\n'))).toThrow();
  });
});
