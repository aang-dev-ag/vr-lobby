import { describe, expect, it } from 'vitest';
import vectors from '../../../protocol/test-vectors.json';
import { FrameDecoder, encodeFramedMessage } from './signaling.ts';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('signaling 4-byte BE framing', () => {
  it('accepts the hello of a newer peer, which is the side that adapts', () => {
    const hello = { type: 'hello', version: 3, peer_id: 0, display_name: 'Host', platform: 'web', added_later: true };
    const frame = encodeFramedMessage(hello as unknown as Parameters<typeof encodeFramedMessage>[0]);
    expect(new FrameDecoder().push(frame)).toEqual([hello]);
  });

  it('accepts the hello of the version before', () => {
    const hello = { type: 'hello', version: 1, peer_id: 1, display_name: 'Guest', platform: 'web' };
    const frame = encodeFramedMessage(hello as unknown as Parameters<typeof encodeFramedMessage>[0]);
    expect(new FrameDecoder().push(frame)).toEqual([hello]);
  });

  it('matches protocol test-vector hex bytes exactly', () => {
    for (const vec of vectors.signaling_frames) {
      const framed = encodeFramedMessage(vec.message as { type: 'bye'; reason: string });
      expect(bytesToHex(framed), vec.name).toBe(vec.hex);

      const dec = new FrameDecoder();
      const out = dec.push(framed);
      expect(out).toEqual([vec.message]);
    }
  });

  it('reassembles split chunks and multiple coalesced frames', () => {
    const a = encodeFramedMessage({ type: 'hello', version: 1, peer_id: 0, display_name: 'Host', platform: 'web' });
    const b = encodeFramedMessage({ type: 'bye', reason: 'done' });
    const combined = new Uint8Array(a.length + b.length);
    combined.set(a, 0);
    combined.set(b, a.length);

    const dec = new FrameDecoder();
    const out = [];
    for (let i = 0; i < combined.length; i += 3) {
      out.push(...dec.push(combined.subarray(i, Math.min(i + 3, combined.length))));
    }
    expect(out.length).toBe(2);
    expect(out[0]).toEqual({ type: 'hello', version: 1, peer_id: 0, display_name: 'Host', platform: 'web' });
    expect(out[1]).toEqual({ type: 'bye', reason: 'done' });
  });

  it('rejects zero-length or oversized frames', () => {
    const dec = new FrameDecoder();
    expect(() => dec.push(new Uint8Array([0, 0, 0, 0]))).toThrow();
    expect(() => dec.push(new Uint8Array([0x01, 0x00, 0x00, 0x00]))).toThrow();
  });
});
