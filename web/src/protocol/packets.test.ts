import { describe, expect, it } from 'vitest';
import schema from '../../../protocol/schema.json';
import vectors from '../../../protocol/test-vectors.json';
import { ARKIT52, oculusVisemesToArkit52 } from './arkit52.ts';
import { AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_FACE, AVATAR_FLAG_HAS_HANDS, AVATAR_FLAG_SPEAKING, AVATAR_MAGIC_VER, AVATAR_POSE_PACKET_BYTES, HAND_FINGER_JOINT_COUNT, HAND_JOINTS_BYTES, HAND_JOINT_COUNT, HAND_JOINT_UNIT_MM, HAND_WRIST_BYTES, HANDS_FLAG_LEFT, HANDS_FLAG_LEFT_JOINTS, HANDS_FLAG_RIGHT, HANDS_FLAG_RIGHT_JOINTS, decodeAvatarPacket, decodeSmallestThree, encodeAvatarPacket, encodeSmallestThree, isNewerSeq, packBlinkFlags, unpackBlinkFlags, type QuatTuple } from './packets.ts';
import { isControlMessage } from './controlMessages.ts';
import { PROTOCOL_VERSION, SIGNALING_MAX_FRAME_BYTES, SIGNALING_PORT } from './signalingMessages.ts';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function assertQuatClose(actual: QuatTuple, expected: number[], tol: number): void {
  const dot =
    actual[0] * expected[0] +
    actual[1] * expected[1] +
    actual[2] * expected[2] +
    actual[3] * expected[3];
  const sign = dot < 0 ? -1 : 1;
  for (let i = 0; i < 4; i++) {
    expect(Math.abs(actual[i] * sign - expected[i])).toBeLessThanOrEqual(tol);
  }
}

describe('protocol test vectors', () => {
  it('matches smallest-three quaternion vectors bit-for-bit', () => {
    for (const vec of vectors.quaternion_round_trips) {
      const packed = encodeSmallestThree(vec.input as QuatTuple);
      expect(packed, vec.name).toBe(vec.packed_u32);
      expect(packed.toString(16).padStart(8, '0'), vec.name).toBe(vec.packed_hex_be);

      const decoded = decodeSmallestThree(packed);
      assertQuatClose(decoded, vec.decoded, 1e-6);
      assertQuatClose(decoded, vec.input, vec.max_error_tolerance);
    }
  });

  it('matches avatar packet hex vectors byte-for-byte', () => {
    for (const vec of vectors.avatar_packets) {
      const encoded = encodeAvatarPacket({
        peerId: vec.decoded.peer_id,
        flags: vec.decoded.flags,
        seq: vec.decoded.seq,
        mediaTsMs: vec.decoded.media_ts_ms,
        deltaPosMm: vec.decoded.delta_pos_mm as [number, number, number],
        deltaRotQuat: vec.decoded.delta_rot_quat as QuatTuple,
        eyeGaze: vec.decoded.eye_gaze as [number, number],
        blinkFlags: vec.decoded.blink_flags,
        ...(vec.decoded.arkit52 ? { arkit52: Uint8Array.from(vec.decoded.arkit52) } : {}),
      });
      expect(encoded.byteLength, vec.name).toBe(vec.expected_length);
      expect(bytesToHex(encoded), vec.name).toBe(vec.hex);

      const decoded = decodeAvatarPacket(hexToBytes(vec.hex));
      expect(decoded, vec.name).not.toBeNull();
      expect(decoded!.peerId).toBe(vec.decoded.peer_id);
      expect(decoded!.flags).toBe(vec.decoded.flags);
      expect(decoded!.seq).toBe(vec.decoded.seq);
      expect(decoded!.mediaTsMs).toBe(vec.decoded.media_ts_ms);
      expect(decoded!.deltaPosMm).toEqual(vec.decoded.delta_pos_mm);
      assertQuatClose(decoded!.deltaRotQuat, vec.decoded.delta_rot_quat, 0.002);
      expect(decoded!.eyeGaze).toEqual(vec.decoded.eye_gaze);
      expect(decoded!.blinkFlags).toBe(vec.decoded.blink_flags);
      if (vec.decoded.arkit52) {
        expect(Array.from(decoded!.arkit52!)).toEqual(vec.decoded.arkit52);
      } else {
        expect(decoded!.arkit52).toBeUndefined();
      }
    }
  });

  it('rejects bad magic or truncated packets', () => {
    const valid = hexToBytes(vectors.avatar_packets[0].hex);
    expect(decodeAvatarPacket(valid.slice(0, 21))).toBeNull();
    const badMagic = valid.slice();
    badMagic[0] = AVATAR_MAGIC_VER ^ 0xff;
    expect(decodeAvatarPacket(badMagic)).toBeNull();
    const truncatedFace = hexToBytes(vectors.avatar_packets[1].hex).slice(0, 40);
    expect(decodeAvatarPacket(truncatedFace)).toBeNull();
  });

  it('matches wrap-aware sequence ordering vectors', () => {
    for (const vec of vectors.sequence_ordering) {
      expect(isNewerSeq(vec.candidate, vec.last), `${vec.candidate} vs ${vec.last}`).toBe(vec.is_newer);
    }
  });

  it('round-trips blink flags and maps Oculus visemes to ARKit-52', () => {
    const packed = packBlinkFlags(true, false, 0.5);
    const unpacked = unpackBlinkFlags(packed);
    expect(unpacked.leftBlink).toBe(true);
    expect(unpacked.rightBlink).toBe(false);
    expect(Math.abs(unpacked.openness - 0.5)).toBeLessThan(0.02);

    const weights = oculusVisemesToArkit52({ viseme_aa: 1, viseme_O: 0.5 });
    expect(weights.length).toBe(52);
    expect(weights[ARKIT52.jawOpen]).toBe(255);
    expect(weights[ARKIT52.mouthFunnel]).toBeGreaterThan(100);
    expect(weights[ARKIT52.eyeBlinkLeft]).toBe(0);
  });

  it('validates rtc_signal control messages for sdp/ice and rejects hello', () => {
    expect(
      isControlMessage({
        type: 'rtc_signal',
        signal: { type: 'sdp', sdp_type: 'offer', sdp: 'v=0\r\n' },
      }),
    ).toBe(true);
    expect(
      isControlMessage({
        type: 'rtc_signal',
        signal: { type: 'ice', candidate: 'candidate:1 1 UDP 1 127.0.0.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      }),
    ).toBe(true);
    expect(
      isControlMessage({
        type: 'rtc_signal',
        signal: { type: 'hello', version: 1, peer_id: 0, display_name: 'Host', platform: 'web' },
      }),
    ).toBe(false);
    expect(isControlMessage({ type: 'rtc_signal', signal: { type: 'bye' } })).toBe(false);
    expect(isControlMessage({ type: 'room_tool', peer_id: 1, tool: 'game_table', on: false })).toBe(true);
    expect(isControlMessage({ type: 'room_tool', peer_id: 1, tool: 'other', on: false })).toBe(false);
    expect(isControlMessage({ type: 'room_tool', peer_id: 1, tool: 'game_table', on: 'no' })).toBe(false);
  });

  it('matches hand-tracking packet vectors byte-for-byte', () => {
    for (const vec of vectors.avatar_hand_packets) {
      const toHand = (h: { wrist_pos_mm: number[]; wrist_rot_quat: number[]; joints?: number[] } | undefined) =>
        h && {
          wristPosMm: h.wrist_pos_mm as [number, number, number],
          wristRotQuat: h.wrist_rot_quat as QuatTuple,
          ...(h.joints ? { joints: Int8Array.from(h.joints) } : {}),
        };
      const hands = vec.decoded.hands as {
        left?: { wrist_pos_mm: number[]; wrist_rot_quat: number[]; joints?: number[] };
        right?: { wrist_pos_mm: number[]; wrist_rot_quat: number[]; joints?: number[] };
      };
      const left = toHand(hands.left);
      const right = toHand(hands.right);
      const encoded = encodeAvatarPacket({
        peerId: vec.decoded.peer_id,
        flags: vec.decoded.flags,
        seq: vec.decoded.seq,
        mediaTsMs: vec.decoded.media_ts_ms,
        deltaPosMm: vec.decoded.delta_pos_mm as [number, number, number],
        deltaRotQuat: vec.decoded.delta_rot_quat as QuatTuple,
        eyeGaze: vec.decoded.eye_gaze as [number, number],
        blinkFlags: vec.decoded.blink_flags,
        hands: { ...(left ? { left } : {}), ...(right ? { right } : {}) },
      });
      expect(encoded.byteLength, vec.name).toBe(vec.expected_length);
      expect(bytesToHex(encoded), vec.name).toBe(vec.hex);

      const decoded = decodeAvatarPacket(hexToBytes(vec.hex));
      expect(decoded, vec.name).not.toBeNull();
      for (const side of ['left', 'right'] as const) {
        const want = hands[side];
        const got = decoded!.hands?.[side];
        if (!want) {
          expect(got, `${vec.name} ${side}`).toBeUndefined();
          continue;
        }
        expect(got!.wristPosMm).toEqual(want.wrist_pos_mm);
        assertQuatClose(got!.wristRotQuat, want.wrist_rot_quat, 0.002);
        expect(got!.joints ? Array.from(got!.joints) : undefined).toEqual(want.joints);
      }
    }
  });

  it('appends hands after the face block and rejects truncated hand blocks', () => {
    const joints = new Int8Array(HAND_JOINTS_BYTES).map((_, i) => (i % 2 === 0 ? i - 36 : 36 - i));
    const encoded = encodeAvatarPacket({
      peerId: 1,
      flags: AVATAR_FLAG_HAS_FACE | AVATAR_FLAG_HAS_HANDS,
      seq: 7,
      mediaTsMs: 1234,
      deltaPosMm: [10, -20, 30],
      deltaRotQuat: [0, 0, 0, 1],
      eyeGaze: [0, 0],
      blinkFlags: 0,
      arkit52: new Uint8Array(52).fill(9),
      hands: { right: { wristPosMm: [250, -300, -400], wristRotQuat: [0, 0, 0, 1], joints } },
    });
    expect(encoded.byteLength).toBe(74 + 1 + 10 + HAND_JOINTS_BYTES);
    const decoded = decodeAvatarPacket(encoded)!;
    expect(decoded.arkit52![0]).toBe(9);
    expect(decoded.hands!.left).toBeUndefined();
    expect(decoded.hands!.right!.wristPosMm).toEqual([250, -300, -400]);
    expect(Array.from(decoded.hands!.right!.joints!)).toEqual(Array.from(joints));
    expect(decodeAvatarPacket(encoded.slice(0, encoded.byteLength - 1))).toBeNull();

    // A v1 packet without the flag still decodes, with no hands.
    const plain = decodeAvatarPacket(hexToBytes(vectors.avatar_packets[0].hex))!;
    expect(plain.hands).toBeUndefined();
    expect(hexToBytes(vectors.avatar_packets[0].hex).byteLength).toBe(AVATAR_POSE_PACKET_BYTES);
  });

  it('keeps schema x-constants synced with packet constants', () => {
    const c = schema['x-constants'];
    expect(c.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(c.signalingPort).toBe(SIGNALING_PORT);
    expect(c.signalingMaxFrameBytes).toBe(SIGNALING_MAX_FRAME_BYTES);
    expect(c.avatarFlags.hasFace).toBe(AVATAR_FLAG_HAS_FACE);
    expect(c.avatarFlags.hasEyeGaze).toBe(AVATAR_FLAG_HAS_EYE_GAZE);
    expect(c.avatarFlags.speaking).toBe(AVATAR_FLAG_SPEAKING);
    expect(c.avatarFlags.hasHands).toBe(AVATAR_FLAG_HAS_HANDS);
    expect(c.handJointCount).toBe(HAND_JOINT_COUNT);
    expect(c.handFingerJointCount).toBe(HAND_FINGER_JOINT_COUNT);
    expect(c.handWristBytes).toBe(HAND_WRIST_BYTES);
    expect(c.handJointsBytes).toBe(HAND_JOINTS_BYTES);
    expect(c.handJointUnitMm).toBe(HAND_JOINT_UNIT_MM);
    expect(c.avatarMaxPacketBytes).toBe(74 + 1 + 2 * (HAND_WRIST_BYTES + HAND_JOINTS_BYTES));
    expect(c.handsFlags.left).toBe(HANDS_FLAG_LEFT);
    expect(c.handsFlags.right).toBe(HANDS_FLAG_RIGHT);
    expect(c.handsFlags.leftJoints).toBe(HANDS_FLAG_LEFT_JOINTS);
    expect(c.handsFlags.rightJoints).toBe(HANDS_FLAG_RIGHT_JOINTS);
  });
});

describe('fireworks', () => {
  it('takes a start with how far in it is, and an end', () => {
    expect(isControlMessage({ type: 'fireworks', on: true, at_ms: 0 })).toBe(true);
    expect(isControlMessage({ type: 'fireworks', on: false, at_ms: 0 })).toBe(true);
    expect(isControlMessage({ type: 'fireworks', on: true, at_ms: 250_000 })).toBe(true);
    for (const bad of [{ on: 'yes', at_ms: 0 }, { on: true }, { on: true, at_ms: -1 }, { on: true, at_ms: Number.NaN }, { on: true, at_ms: 1e9 }]) {
      expect(isControlMessage({ type: 'fireworks', ...bad })).toBe(false);
    }
  });
});

describe('backdrop_change', () => {
  it('accepts a backdrop id and rejects anything else', () => {
    expect(isControlMessage({ type: 'backdrop_change', backdrop: 'ink-mountains' })).toBe(true);
    for (const backdrop of [undefined, 3, '', 'Not An Id', 'x'.repeat(33)]) {
      expect(isControlMessage({ type: 'backdrop_change', backdrop })).toBe(false);
    }
  });
});

describe('screen_limits', () => {
  it('accepts sane limits and rejects anything that could stall or blow up the encoder', () => {
    const msg = { type: 'screen_limits', peer_id: 1, max_pixels: 1280 * 720, max_fps: 30 };
    expect(isControlMessage(msg)).toBe(true);
    for (const bad of [{ max_pixels: 0 }, { max_pixels: 1e9 }, { max_pixels: NaN }, { max_fps: 0 }, { max_fps: '30' }]) {
      expect(isControlMessage({ ...msg, ...bad })).toBe(false);
    }
  });
});
