import { ARKIT52_COUNT } from './arkit52.ts';

export const PROTOCOL_VERSION = 1;
export const SIGNALING_PORT = 100;
export const SIGNALING_MAX_FRAME_BYTES = 1_048_576;

export const AVATAR_MAGIC_VER = 0xa1;
export const AVATAR_HEADER_BYTES = 3;
export const AVATAR_POSE_BYTES = 19;
export const AVATAR_FACE_BYTES = ARKIT52_COUNT;
export const AVATAR_POSE_PACKET_BYTES = AVATAR_HEADER_BYTES + AVATAR_POSE_BYTES; // 22
export const AVATAR_POSE_FACE_PACKET_BYTES = AVATAR_POSE_PACKET_BYTES + AVATAR_FACE_BYTES; // 74

export const AVATAR_FLAG_HAS_FACE = 0x01;
export const AVATAR_FLAG_HAS_EYE_GAZE = 0x02;
export const AVATAR_FLAG_SPEAKING = 0x04;
export const AVATAR_FLAG_HAS_HANDS = 0x08;

/** WebXR hand skeleton: wrist + 24 finger joints, in XRHand iteration order. */
export const HAND_JOINT_COUNT = 25;
export const HAND_FINGER_JOINT_COUNT = HAND_JOINT_COUNT - 1;
export const HAND_WRIST_BYTES = 10;
export const HAND_JOINTS_BYTES = HAND_FINGER_JOINT_COUNT * 3; // 72
/** Finger joint offsets are int8 in units of 2 mm, expressed in the wrist's local frame. */
export const HAND_JOINT_UNIT_MM = 2;

export const HANDS_FLAG_LEFT = 0x01;
export const HANDS_FLAG_RIGHT = 0x02;
export const HANDS_FLAG_LEFT_JOINTS = 0x04;
export const HANDS_FLAG_RIGHT_JOINTS = 0x08;

export const BLINK_FLAG_LEFT = 0x01;
export const BLINK_FLAG_RIGHT = 0x02;

export const EYE_GAZE_MAX_DEG = 60;
const INV_SQRT2 = Math.SQRT1_2;
const SMALLEST_THREE_MAX_Q = 1023;

export type Platform = 'web' | 'steam-frame';
export type LobbyLayout = 'co-watch' | 'conversational';
export type QuatTuple = [x: number, y: number, z: number, w: number];
export type Vec3Tuple = [x: number, y: number, z: number];

export interface WireHand {
  /** Seat-relative wrist (or controller grip) position in millimetres. */
  wristPosMm: Vec3Tuple;
  /** Seat-relative wrist orientation. */
  wristRotQuat: QuatTuple;
  /** 24 finger joints × (x, y, z) int8 offsets from the wrist; absent for controller-only hands. */
  joints?: Int8Array;
}

export interface WireHands {
  left?: WireHand;
  right?: WireHand;
}


export interface AvatarPacket {
  peerId: number;
  flags: number;
  seq: number;
  mediaTsMs: number;
  deltaPosMm: Vec3Tuple;
  deltaRotQuat: QuatTuple;
  eyeGaze: [yaw: number, pitch: number];
  blinkFlags: number;
  arkit52?: Uint8Array;
  hands?: WireHands;
}

export type SignalingMessage =
  | {
      type: 'hello';
      version: 1;
      peer_id: number;
      display_name: string;
      platform: Platform;
    }
  | {
      type: 'ice_servers';
      iceServers: RTCIceServer[];
    }
  | {
      type: 'sdp';
      sdp_type: 'offer' | 'answer';
      sdp: string;
    }
  | {
      type: 'ice';
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | {
      type: 'bye';
      reason?: string;
    };

export type ControlMessage =
  | {
      type: 'peer_info';
      peer_id: number;
      display_name: string;
      platform: Platform;
      seat_index?: number;
    }
  | {
      type: 'layout_change';
      layout: LobbyLayout;
    }
  | {
      /** The lobby's background changed; receivers ignore ids they do not know. */
      type: 'backdrop_change';
      backdrop: string;
    }
  | {
      type: 'screen_state';
      peer_id: number;
      sharing: boolean;
      width: number;
      height: number;
      label?: string;
    }
  | {
      /** The most shared-screen video the sender wants to receive; sent again while a share runs. */
      type: 'screen_limits';
      peer_id: number;
      max_pixels: number;
      max_fps: number;
    }
  | {
      type: 'voice_state';
      peer_id: number;
      muted: boolean;
      handoff_reason?: string;
      game_name?: string;
    }
  | {
      type: 'pointer';
      peer_id: number;
      visible: boolean;
      u: number;
      v: number;
      screen_owner_peer_id: number;
    }
  | {
      type: 'rtc_signal';
      signal: Extract<SignalingMessage, { type: 'sdp' | 'ice' }>;
    }
  | {
      /** The sender's installed games (replaces any earlier list; empty = shelf cleared). */
      type: 'game_library';
      peer_id: number;
      games: Array<{ app_id: number; name: string }>;
    }
  | {
      /** Small JPEG cover for one game, so a player who does not have it still sees its label. */
      type: 'game_art';
      app_id: number;
      jpeg_b64: string;
    }
  | {
      /** A game cartridge was picked up, put back on its rack, or pushed into the console. */
      type: 'cartridge';
      /** Who did it. */
      peer_id: number;
      /** Whose library the cartridge belongs to. */
      owner_peer_id: number;
      app_id: number;
      state: 'shelf' | 'held' | 'console';
      hand?: 'left' | 'right';
      /** With state 'console': true when just pushed in (start the launch), false when only re-syncing. */
      launch?: boolean;
    }
  | {
      /** A room tool was switched on or off from the tools menu; applies to both players. */
      type: 'room_tool';
      /** Who switched it. */
      peer_id: number;
      tool: RoomTool;
      on: boolean;
    }
  | {
      /** Redneck Golf: the sender picked one of their bolas up, or put it back unthrown. */
      type: 'golf_bola';
      peer_id: number;
      game: number;
      bola: number;
      state: 'rack' | 'held';
      hand?: 'left' | 'right';
    }
  | {
      /** Redneck Golf: the sender threw a bola. `p` and `v` start the same flight on both sides. */
      type: 'golf_throw';
      peer_id: number;
      game: number;
      bola: number;
      /** 10 particles × [x, y, z] in mm, in the course's frame. */
      p: number[];
      /** The same particles' velocities in mm/s. */
      v: number[];
    }
  | {
      /** Redneck Golf: the sender's thrown bola came to rest. 0 = missed, 1..3 = hanging from that rung. */
      type: 'golf_result';
      peer_id: number;
      game: number;
      bola: number;
      rung: number;
    }
  | {
      /** Redneck Golf: the whole score. Sent for a new game, and by the host when a friend joins. */
      type: 'golf_state';
      peer_id: number;
      game: number;
      round: number;
      turn: 0 | 1;
      scores: [number, number];
      round_points: [number, number];
      thrown: [number, number];
      overtime: boolean;
      winner: 0 | 1 | null;
      /** Seat 0's three bolas, then seat 1's: -1 = not thrown this round, 0 = missed, 1..3 = on that rung. */
      rungs: number[];
    };

/** Things in the room that the tools menu switches on and off for both players. */
export type RoomTool = 'game_table' | 'redneck_golf';

export const GOLF_BOLAS_PER_PLAYER = 3;
/** Numbers in `golf_throw.p` and `.v`: 10 particles × 3. */
export const GOLF_THROW_FLOATS = 30;
export const GOLF_POS_LIMIT_MM = 32_000;
export const GOLF_VEL_LIMIT_MM_S = 60_000;
export const GOLF_MAX_SCORE = 10_000;

export const GAME_LIBRARY_MAX_GAMES = 200;
export const GAME_NAME_MAX_LENGTH = 128;
export const GAME_ART_MAX_B64_LENGTH = 40_000;

function isAppId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 0xffffffff;
}

function isIntIn(v: unknown, lo: number, hi: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
}

function isIntList(v: unknown, length: number, lo: number, hi: number): boolean {
  return Array.isArray(v) && v.length === length && v.every((n) => isIntIn(n, lo, hi));
}

/** The fields every Redneck Golf message about one bola starts with. */
function isGolfBola(v: Record<string, unknown>): boolean {
  return isPeerId(v.peer_id) && isIntIn(v.game, 0, 0xffffffff) && isIntIn(v.bola, 0, GOLF_BOLAS_PER_PLAYER - 1);
}

function isPeerId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function normalizeQuat(q: Readonly<QuatTuple>): QuatTuple {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len === 0) {
    return [0, 0, 0, 1];
  }
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/**
 * Smallest-three quaternion packing into a 32-bit unsigned integer:
 * - bits 31..30: index (0..3) of largest-magnitude component in [x, y, z, w]
 * - bits 29..20, 19..10, 9..0: remaining 3 components quantized to [0..1023]
 *   over [-1/sqrt(2), +1/sqrt(2)], with largest component forced non-negative.
 */
export function encodeSmallestThree(qInput: Readonly<QuatTuple>): number {
  const q = normalizeQuat(qInput);
  let largest = 0;
  let maxAbs = Math.abs(q[0]);
  for (let i = 1; i < 4; i++) {
    const a = Math.abs(q[i]);
    if (a > maxAbs) {
      maxAbs = a;
      largest = i;
    }
  }
  if (q[largest] < 0) {
    q[0] = -q[0];
    q[1] = -q[1];
    q[2] = -q[2];
    q[3] = -q[3];
  }
  const rest: number[] = [];
  for (let i = 0; i < 4; i++) {
    if (i !== largest) rest.push(q[i]);
  }
  const enc0 = quantizeComponent(rest[0]);
  const enc1 = quantizeComponent(rest[1]);
  const enc2 = quantizeComponent(rest[2]);
  return (((largest & 0x3) << 30) | (enc0 << 20) | (enc1 << 10) | enc2) >>> 0;
}

function quantizeComponent(v: number): number {
  const c = clamp(v, -INV_SQRT2, INV_SQRT2);
  return clamp(Math.round(((c + INV_SQRT2) / (2 * INV_SQRT2)) * SMALLEST_THREE_MAX_Q), 0, SMALLEST_THREE_MAX_Q);
}

export function decodeSmallestThree(packed: number): QuatTuple {
  const u = packed >>> 0;
  const largest = (u >>> 30) & 0x3;
  const qa = (u >>> 20) & 0x3ff;
  const qb = (u >>> 10) & 0x3ff;
  const qc = u & 0x3ff;
  const a = (qa / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const b = (qb / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const c = (qc / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const wLargest = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
  const vals = [a, b, c];
  const out: QuatTuple = [0, 0, 0, 0];
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    out[i] = i === largest ? wLargest : vals[idx++];
  }
  return normalizeQuat(out);
}

/**
 * Wrap-aware uint16 sequence ordering (half-range window: 32768).
 */
export function isNewerSeq(candidate: number, last: number): boolean {
  const diff = (candidate - last) & 0xffff;
  return diff !== 0 && diff < 0x8000;
}

export function encodeEyeGazeDeg(deg: number): number {
  return clamp(Math.round((clamp(deg, -EYE_GAZE_MAX_DEG, EYE_GAZE_MAX_DEG) / EYE_GAZE_MAX_DEG) * 127), -127, 127);
}

export function decodeEyeGazeDeg(encoded: number): number {
  return (clamp(encoded, -127, 127) / 127) * EYE_GAZE_MAX_DEG;
}

export function packBlinkFlags(leftBlink: boolean, rightBlink: boolean, openness01: number): number {
  const open6 = clamp(Math.round(clamp(openness01, 0, 1) * 63), 0, 63);
  return ((open6 << 2) | (leftBlink ? BLINK_FLAG_LEFT : 0) | (rightBlink ? BLINK_FLAG_RIGHT : 0)) & 0xff;
}

export function unpackBlinkFlags(flags: number): {
  leftBlink: boolean;
  rightBlink: boolean;
  openness: number;
} {
  return {
    leftBlink: (flags & BLINK_FLAG_LEFT) !== 0,
    rightBlink: (flags & BLINK_FLAG_RIGHT) !== 0,
    openness: ((flags >>> 2) & 0x3f) / 63,
  };
}

export function encodeAvatarPacket(packet: AvatarPacket): Uint8Array {
  const hasFace = (packet.flags & AVATAR_FLAG_HAS_FACE) !== 0;
  if (hasFace && (!packet.arkit52 || packet.arkit52.length !== ARKIT52_COUNT)) {
    throw new Error(`arkit52 must contain exactly ${ARKIT52_COUNT} bytes when has_face flag is set`);
  }
  const hasHands = (packet.flags & AVATAR_FLAG_HAS_HANDS) !== 0;
  if (hasHands && !packet.hands) {
    throw new Error('hands must be provided when has_hands flag is set');
  }
  const faceEnd = hasFace ? AVATAR_POSE_FACE_PACKET_BYTES : AVATAR_POSE_PACKET_BYTES;
  const buf = new Uint8Array(faceEnd + (hasHands && packet.hands ? handsBlockBytes(packet.hands) : 0));
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, AVATAR_MAGIC_VER);
  dv.setUint8(1, packet.peerId & 0xff);
  dv.setUint8(2, packet.flags & 0xff);
  dv.setUint16(3, packet.seq & 0xffff, true);
  dv.setUint32(5, packet.mediaTsMs >>> 0, true);
  dv.setInt16(9, clamp(Math.round(packet.deltaPosMm[0]), -32768, 32767), true);
  dv.setInt16(11, clamp(Math.round(packet.deltaPosMm[1]), -32768, 32767), true);
  dv.setInt16(13, clamp(Math.round(packet.deltaPosMm[2]), -32768, 32767), true);
  dv.setUint32(15, encodeSmallestThree(packet.deltaRotQuat), true);
  dv.setInt8(19, clamp(Math.round(packet.eyeGaze[0]), -127, 127));
  dv.setInt8(20, clamp(Math.round(packet.eyeGaze[1]), -127, 127));
  dv.setUint8(21, packet.blinkFlags & 0xff);
  if (hasFace && packet.arkit52) {
    buf.set(packet.arkit52, AVATAR_POSE_PACKET_BYTES);
  }
  if (hasHands && packet.hands) {
    writeHandsBlock(dv, buf, faceEnd, packet.hands);
  }
  return buf;
}

function handsBlockBytes(hands: Readonly<WireHands>): number {
  let n = 1;
  for (const hand of [hands.left, hands.right]) {
    if (hand) n += HAND_WRIST_BYTES + (hand.joints ? HAND_JOINTS_BYTES : 0);
  }
  return n;
}

function writeHandsBlock(dv: DataView, buf: Uint8Array, start: number, hands: Readonly<WireHands>): void {
  let flags = 0;
  if (hands.left) flags |= HANDS_FLAG_LEFT | (hands.left.joints ? HANDS_FLAG_LEFT_JOINTS : 0);
  if (hands.right) flags |= HANDS_FLAG_RIGHT | (hands.right.joints ? HANDS_FLAG_RIGHT_JOINTS : 0);
  dv.setUint8(start, flags);
  let off = start + 1;
  for (const hand of [hands.left, hands.right]) {
    if (!hand) continue;
    for (let i = 0; i < 3; i++) {
      dv.setInt16(off + i * 2, clamp(Math.round(hand.wristPosMm[i]), -32768, 32767), true);
    }
    dv.setUint32(off + 6, encodeSmallestThree(hand.wristRotQuat), true);
    off += HAND_WRIST_BYTES;
    if (hand.joints) {
      if (hand.joints.length !== HAND_JOINTS_BYTES) {
        throw new Error(`hand joints must contain exactly ${HAND_JOINTS_BYTES} bytes`);
      }
      buf.set(new Uint8Array(hand.joints.buffer, hand.joints.byteOffset, HAND_JOINTS_BYTES), off);
      off += HAND_JOINTS_BYTES;
    }
  }
}

function readHandsBlock(dv: DataView, bytes: Uint8Array, start: number): WireHands | null {
  if (bytes.byteLength < start + 1) return null;
  const flags = dv.getUint8(start);
  let off = start + 1;
  const hands: WireHands = {};
  const sides = [
    ['left', HANDS_FLAG_LEFT, HANDS_FLAG_LEFT_JOINTS],
    ['right', HANDS_FLAG_RIGHT, HANDS_FLAG_RIGHT_JOINTS],
  ] as const;
  for (const [side, presentBit, jointsBit] of sides) {
    if ((flags & presentBit) === 0) continue;
    const hasJoints = (flags & jointsBit) !== 0;
    if (bytes.byteLength < off + HAND_WRIST_BYTES + (hasJoints ? HAND_JOINTS_BYTES : 0)) return null;
    const hand: WireHand = {
      wristPosMm: [dv.getInt16(off, true), dv.getInt16(off + 2, true), dv.getInt16(off + 4, true)],
      wristRotQuat: decodeSmallestThree(dv.getUint32(off + 6, true)),
    };
    off += HAND_WRIST_BYTES;
    if (hasJoints) {
      hand.joints = new Int8Array(bytes.slice(off, off + HAND_JOINTS_BYTES).buffer);
      off += HAND_JOINTS_BYTES;
    }
    hands[side] = hand;
  }
  return hands;
}

export function decodeAvatarPacket(bytes: Uint8Array): AvatarPacket | null {
  if (bytes.byteLength < AVATAR_POSE_PACKET_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint8(0) !== AVATAR_MAGIC_VER) return null;
  const peerId = dv.getUint8(1);
  const flags = dv.getUint8(2);
  const hasFace = (flags & AVATAR_FLAG_HAS_FACE) !== 0;
  if (hasFace && bytes.byteLength < AVATAR_POSE_FACE_PACKET_BYTES) return null;
  const seq = dv.getUint16(3, true);
  const mediaTsMs = dv.getUint32(5, true);
  const deltaPosMm: Vec3Tuple = [
    dv.getInt16(9, true),
    dv.getInt16(11, true),
    dv.getInt16(13, true),
  ];
  const deltaRotQuat = decodeSmallestThree(dv.getUint32(15, true));
  const eyeGaze: [number, number] = [dv.getInt8(19), dv.getInt8(20)];
  const blinkFlags = dv.getUint8(21);
  const packet: AvatarPacket = {
    peerId,
    flags,
    seq,
    mediaTsMs,
    deltaPosMm,
    deltaRotQuat,
    eyeGaze,
    blinkFlags,
  };
  if (hasFace) {
    packet.arkit52 = bytes.slice(AVATAR_POSE_PACKET_BYTES, AVATAR_POSE_FACE_PACKET_BYTES);
  }
  if ((flags & AVATAR_FLAG_HAS_HANDS) !== 0) {
    const hands = readHandsBlock(dv, bytes, hasFace ? AVATAR_POSE_FACE_PACKET_BYTES : AVATAR_POSE_PACKET_BYTES);
    if (!hands) return null;
    packet.hands = hands;
  }
  return packet;
}

export function isSignalingMessage(value: unknown): value is SignalingMessage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'hello':
      return (
        v.version === PROTOCOL_VERSION &&
        typeof v.peer_id === 'number' &&
        typeof v.display_name === 'string' &&
        (v.platform === 'web' || v.platform === 'steam-frame')
      );
    case 'ice_servers':
      return Array.isArray(v.iceServers);
    case 'sdp':
      return (v.sdp_type === 'offer' || v.sdp_type === 'answer') && typeof v.sdp === 'string';
    case 'ice':
      return (
        typeof v.candidate === 'string' &&
        (typeof v.sdpMid === 'string' || v.sdpMid === null) &&
        (typeof v.sdpMLineIndex === 'number' || v.sdpMLineIndex === null)
      );
    case 'bye':
      return v.reason === undefined || typeof v.reason === 'string';
    default:
      return false;
  }
}

export function isControlMessage(value: unknown): value is ControlMessage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'peer_info':
      return (
        typeof v.peer_id === 'number' &&
        typeof v.display_name === 'string' &&
        (v.platform === 'web' || v.platform === 'steam-frame')
      );
    case 'layout_change':
      return v.layout === 'co-watch' || v.layout === 'conversational';
    case 'backdrop_change':
      return typeof v.backdrop === 'string' && /^[a-z0-9-]{1,32}$/.test(v.backdrop);
    case 'screen_state':
      return (
        typeof v.peer_id === 'number' &&
        typeof v.sharing === 'boolean' &&
        typeof v.width === 'number' &&
        typeof v.height === 'number'
      );
    case 'screen_limits':
      return (
        isPeerId(v.peer_id) &&
        Number.isInteger(v.max_pixels) &&
        (v.max_pixels as number) >= 64_000 &&
        (v.max_pixels as number) <= 16_000_000 &&
        Number.isInteger(v.max_fps) &&
        (v.max_fps as number) >= 1 &&
        (v.max_fps as number) <= 120
      );
    case 'voice_state':
      return typeof v.peer_id === 'number' && typeof v.muted === 'boolean';
    case 'pointer':
      return (
        typeof v.peer_id === 'number' &&
        typeof v.visible === 'boolean' &&
        typeof v.u === 'number' &&
        typeof v.v === 'number' &&
        typeof v.screen_owner_peer_id === 'number'
      );
    case 'rtc_signal':
      return (
        isSignalingMessage(v.signal) &&
        (v.signal.type === 'sdp' || v.signal.type === 'ice')
      );
    case 'game_library':
      return (
        isPeerId(v.peer_id) &&
        Array.isArray(v.games) &&
        v.games.length <= GAME_LIBRARY_MAX_GAMES &&
        v.games.every((g: unknown) => {
          if (!g || typeof g !== 'object') return false;
          const game = g as Record<string, unknown>;
          return isAppId(game.app_id) && typeof game.name === 'string' && game.name.length <= GAME_NAME_MAX_LENGTH;
        })
      );
    case 'game_art':
      return (
        isAppId(v.app_id) &&
        typeof v.jpeg_b64 === 'string' &&
        v.jpeg_b64.length > 0 &&
        v.jpeg_b64.length <= GAME_ART_MAX_B64_LENGTH &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(v.jpeg_b64)
      );
    case 'cartridge':
      return (
        isPeerId(v.peer_id) &&
        isPeerId(v.owner_peer_id) &&
        isAppId(v.app_id) &&
        (v.state === 'shelf' || v.state === 'held' || v.state === 'console') &&
        (v.hand === undefined || v.hand === 'left' || v.hand === 'right') &&
        (v.launch === undefined || typeof v.launch === 'boolean')
      );
    case 'room_tool':
      return isPeerId(v.peer_id) && (v.tool === 'game_table' || v.tool === 'redneck_golf') && typeof v.on === 'boolean';
    case 'golf_bola':
      return (
        isGolfBola(v) &&
        (v.state === 'rack' || v.state === 'held') &&
        (v.hand === undefined || v.hand === 'left' || v.hand === 'right')
      );
    case 'golf_throw':
      return (
        isGolfBola(v) &&
        isIntList(v.p, GOLF_THROW_FLOATS, -GOLF_POS_LIMIT_MM, GOLF_POS_LIMIT_MM) &&
        isIntList(v.v, GOLF_THROW_FLOATS, -GOLF_VEL_LIMIT_MM_S, GOLF_VEL_LIMIT_MM_S)
      );
    case 'golf_result':
      return isGolfBola(v) && isIntIn(v.rung, 0, 3);
    case 'golf_state':
      return (
        isPeerId(v.peer_id) &&
        isIntIn(v.game, 0, 0xffffffff) &&
        isIntIn(v.round, 0, 0xffffffff) &&
        isIntIn(v.turn, 0, 1) &&
        isIntList(v.scores, 2, 0, GOLF_MAX_SCORE) &&
        isIntList(v.round_points, 2, 0, 3 * GOLF_BOLAS_PER_PLAYER) &&
        isIntList(v.thrown, 2, 0, GOLF_BOLAS_PER_PLAYER) &&
        typeof v.overtime === 'boolean' &&
        (v.winner === null || isIntIn(v.winner, 0, 1)) &&
        isIntList(v.rungs, 2 * GOLF_BOLAS_PER_PLAYER, -1, 3)
      );
    default:
      return false;
  }
}
