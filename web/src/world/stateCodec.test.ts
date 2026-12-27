import { describe, expect, it } from 'vitest';
import vectors from '../../../protocol/test-vectors.json';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import {
  WORLD_STATE_MAX_BODIES,
  WORLD_STATE_MAX_PACKET_BYTES,
  decodeBodyStates,
  encodeBodyStatePackets,
  encodeBodyStates,
} from './stateCodec.ts';
import type { BodyState } from './types.ts';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeBody(nid: number, over: Partial<BodyState> = {}): BodyState {
  return { nid, pos: [0, 0, 0], rot: [0, 0, 0, 1], linvel: [0, 0, 0], sleeping: false, ...over };
}

function expectClose(actual: readonly number[], expected: readonly number[], tolerance: number): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((v, i) => expect(Math.abs(v - expected[i])).toBeLessThanOrEqual(tolerance));
}

describe('body-state packets', () => {
  it('matches the shared test vectors byte for byte', () => {
    expect(vectors.world_state_packets.length).toBeGreaterThan(0);
    for (const vec of vectors.world_state_packets) {
      const bodies = vec.input.bodies.map((b) => ({
        ...b,
        pos: b.pos as Vec3Tuple,
        rot: b.rot as QuatTuple,
        linvel: b.linvel as Vec3Tuple,
      }));
      expect(bytesToHex(encodeBodyStates({ ...vec.input, bodies })), vec.name).toBe(vec.hex);
      const decoded = decodeBodyStates(hexToBytes(vec.hex));
      expect(decoded, vec.name).toMatchObject({ peer_id: vec.input.peer_id, seq: vec.input.seq });
      expect(decoded!.bodies).toHaveLength(vec.decoded_bodies.length);
      vec.decoded_bodies.forEach((want, i) => {
        const got = decoded!.bodies[i];
        expect(got).toMatchObject({ nid: want.nid, pos: want.pos, linvel: want.linvel, sleeping: want.sleeping });
        expectClose(got.rot, want.rot, 0.002);
      });
    }
  });

  it('round-trips within the wire precision', () => {
    const rot: QuatTuple = [0.5, -0.5, 0.5, 0.5];
    const sent = makeBody(40000, { pos: [1.2344, -29.9996, 0.0004], rot, linvel: [-3.217, 9.994, 0], sleeping: true });
    const packet = decodeBodyStates(encodeBodyStates({ peer_id: 1, seq: 65535, bodies: [makeBody(1), sent] }))!;
    expect(packet).toMatchObject({ peer_id: 1, seq: 65535 });
    const got = packet.bodies[1];
    expect(got).toMatchObject({ nid: 40000, sleeping: true });
    expectClose(got.pos, sent.pos, 0.0005001);
    expectClose(got.rot, rot, 0.002);
    expectClose(got.linvel, sent.linvel, 0.005001);
  });

  it('clamps what does not fit and wraps seq', () => {
    const bytes = encodeBodyStates({
      peer_id: 0,
      seq: 65537,
      bodies: [makeBody(1, { pos: [99, -99, 0], linvel: [1e6, -1e6, 0] })],
    });
    const packet = decodeBodyStates(bytes)!;
    expect(packet.seq).toBe(1);
    expect(packet.bodies[0].pos).toEqual([32.767, -32.767, 0]);
    expect(packet.bodies[0].linvel).toEqual([327.67, -327.67, 0]);
  });

  it('decodes from a view into a larger buffer', () => {
    const bytes = encodeBodyStates({ peer_id: 0, seq: 3, bodies: [makeBody(9)] });
    const padded = new Uint8Array(bytes.length + 10);
    padded.set(bytes, 7);
    expect(decodeBodyStates(padded.subarray(7, 7 + bytes.length))?.bodies[0].nid).toBe(9);
  });

  it('drops malformed packets', () => {
    const good = encodeBodyStates({ peer_id: 0, seq: 3, bodies: [makeBody(9), makeBody(10)] });
    expect(decodeBodyStates(good)).not.toBeNull();
    for (let n = 0; n < good.length; n++) expect(decodeBodyStates(good.slice(0, n)), `${n} bytes`).toBeNull();
    expect(decodeBodyStates(Uint8Array.from([...good, 0]))).toBeNull();
    const with_ = (at: number, ...values: number[]): Uint8Array => {
      const copy = good.slice();
      copy.set(values, at);
      return copy;
    };
    expect(decodeBodyStates(with_(0, 0xa1))).toBeNull();
    expect(decodeBodyStates(with_(4, 3))).toBeNull();
    expect(decodeBodyStates(with_(5, 0, 0))).toBeNull();
    expect(decodeBodyStates(with_(5, 0xff, 0xff))).toBeNull();
  });

  it('refuses to encode a body the peer would drop', () => {
    expect(() => encodeBodyStates({ peer_id: 0, seq: 0, bodies: [makeBody(0)] })).toThrow();
  });

  it('splits a long list into numbered packets that fit in a datagram', () => {
    const bodies = Array.from({ length: 256 }, (_, i) => makeBody(i + 1));
    const packets = encodeBodyStatePackets(0, 65534, bodies);
    expect(packets).toHaveLength(Math.ceil(256 / WORLD_STATE_MAX_BODIES));
    for (const p of packets) expect(p.byteLength).toBeLessThanOrEqual(WORLD_STATE_MAX_PACKET_BYTES);
    const decoded = packets.map((p) => decodeBodyStates(p)!);
    expect(decoded.map((p) => p.seq)).toEqual([65534, 65535, 0, 1, 2]);
    expect(decoded.flatMap((p) => p.bodies.map((b) => b.nid))).toEqual(bodies.map((b) => b.nid));
    expect(encodeBodyStatePackets(0, 0, [])).toEqual([]);
  });
});
