/** Binary body-state packets of the `world-state` channel. Layout: protocol/world.md. */
import { clamp, decodeSmallestThree, encodeSmallestThree, type Vec3Tuple } from '../protocol/packets.ts';
import { WORLD_NID_GUEST_MAX, WORLD_NID_HOST_MIN, type BodyState, type BodyStatePacket } from './types.ts';

export const WORLD_STATE_MAGIC_VER = 0xb1;
export const WORLD_STATE_HEADER_BYTES = 5;
export const WORLD_STATE_BODY_BYTES = 19;
/** Small enough to travel in one UDP datagram, so losing one never loses more. */
export const WORLD_STATE_MAX_PACKET_BYTES = 1100;
export const WORLD_STATE_MAX_BODIES = Math.floor(
  (WORLD_STATE_MAX_PACKET_BYTES - WORLD_STATE_HEADER_BYTES) / WORLD_STATE_BODY_BYTES,
); // 57

export const BODY_FLAG_SLEEPING = 0x01;

const MM_PER_M = 1000;
const CM_PER_M = 100;

function isNid(nid: number): boolean {
  return Number.isInteger(nid) && nid >= WORLD_NID_HOST_MIN && nid <= WORLD_NID_GUEST_MAX;
}

function writeVec3(dv: DataView, off: number, v: Readonly<Vec3Tuple>, unitsPerM: number): void {
  for (let i = 0; i < 3; i++) {
    dv.setInt16(off + i * 2, clamp(Math.round(v[i] * unitsPerM), -32767, 32767), true);
  }
}

function readVec3(dv: DataView, off: number, unitsPerM: number): Vec3Tuple {
  return [
    dv.getInt16(off, true) / unitsPerM,
    dv.getInt16(off + 2, true) / unitsPerM,
    dv.getInt16(off + 4, true) / unitsPerM,
  ];
}

export function encodeBodyStates(packet: BodyStatePacket): Uint8Array {
  const { bodies } = packet;
  if (bodies.length > 255) throw new Error('a body-state packet holds at most 255 bodies');
  const buf = new Uint8Array(WORLD_STATE_HEADER_BYTES + bodies.length * WORLD_STATE_BODY_BYTES);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, WORLD_STATE_MAGIC_VER);
  dv.setUint8(1, packet.peer_id & 0xff);
  dv.setUint16(2, packet.seq & 0xffff, true);
  dv.setUint8(4, bodies.length);
  let off = WORLD_STATE_HEADER_BYTES;
  for (const body of bodies) {
    if (!isNid(body.nid)) throw new Error(`invalid nid ${body.nid}`);
    dv.setUint16(off, body.nid, true);
    writeVec3(dv, off + 2, body.pos, MM_PER_M);
    dv.setUint32(off + 8, encodeSmallestThree(body.rot), true);
    writeVec3(dv, off + 12, body.linvel, CM_PER_M);
    dv.setUint8(off + 18, body.sleeping ? BODY_FLAG_SLEEPING : 0);
    off += WORLD_STATE_BODY_BYTES;
  }
  return buf;
}

/** Null for anything but a complete packet of this version. */
export function decodeBodyStates(bytes: Uint8Array): BodyStatePacket | null {
  if (bytes.byteLength < WORLD_STATE_HEADER_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint8(0) !== WORLD_STATE_MAGIC_VER) return null;
  const count = dv.getUint8(4);
  if (bytes.byteLength !== WORLD_STATE_HEADER_BYTES + count * WORLD_STATE_BODY_BYTES) return null;
  const bodies: BodyState[] = [];
  for (let off = WORLD_STATE_HEADER_BYTES; off < bytes.byteLength; off += WORLD_STATE_BODY_BYTES) {
    const nid = dv.getUint16(off, true);
    if (!isNid(nid)) return null;
    bodies.push({
      nid,
      pos: readVec3(dv, off + 2, MM_PER_M),
      rot: decodeSmallestThree(dv.getUint32(off + 8, true)),
      linvel: readVec3(dv, off + 12, CM_PER_M),
      sleeping: (dv.getUint8(off + 18) & BODY_FLAG_SLEEPING) !== 0,
    });
  }
  return { peer_id: dv.getUint8(1), seq: dv.getUint16(2, true), bodies };
}

/**
 * Encodes any number of bodies into packets of at most `WORLD_STATE_MAX_PACKET_BYTES`, numbered
 * `seq`, `seq + 1`, … (wrapping). The caller's next `seq` is `seq` plus the number of packets.
 */
export function encodeBodyStatePackets(peerId: number, seq: number, bodies: readonly BodyState[]): Uint8Array[] {
  const packets: Uint8Array[] = [];
  for (let i = 0; i < bodies.length; i += WORLD_STATE_MAX_BODIES) {
    packets.push(
      encodeBodyStates({
        peer_id: peerId,
        seq: (seq + packets.length) & 0xffff,
        bodies: bodies.slice(i, i + WORLD_STATE_MAX_BODIES),
      }),
    );
  }
  return packets;
}
